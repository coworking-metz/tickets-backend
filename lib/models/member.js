import {differenceInMinutes, isSameDay, isValid, setYear, startOfDay, sub} from 'date-fns'
import {chain, groupBy, isNil, maxBy, sumBy} from 'lodash-es'
import {customAlphabet} from 'nanoid'
import pMap from 'p-map'

import mongo from '../util/mongo.js'
import {buildPictureUrl, buildPolaroidUrl, formatUserOptions, getAnonymousPictureUrl, getUser as getWpUser} from '../util/wordpress.js'

import {computeBalance} from '../calc.js'
import renderDepletedBalance from '../emails/depleted-balance.js'
import renderMissingMembership from '../emails/missing-membership.js'
import renderSettleBalanceDebt from '../emails/settle-balance-debt.js'
import renderUndetectedDevices from '../emails/undetected-devices.js'

import createHttpError from 'http-errors'
import {ErrorCode} from '../util/errors.js'
import {formatDate} from '../dates.js'
import {notifyOnSignal} from '../services/home-assistant.js'
import {getRandomFirstname, getRandomLastname} from '../util/name.js'
import {sendMail} from '../util/sendmail.js'
import * as Activity from './activity.js'
import * as Device from './device.js'
import {computeMembershipEndDate, getMemberMemberships, getMembersMemberships} from './membership.js'
import * as Subscription from './subscription.js'
import * as Ticket from './ticket.js'
import * as Purchase from './purchase.js'
import {countOrdersSinceOnboarding} from './onboarding.js'

const nanoid = customAlphabet('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')

export async function getMemberByBadgeId(badgeId) {
  const user = await mongo.db.collection('users').findOne(
    {
      badgeId: {$regex: `^${badgeId}$`, $options: 'i'}}
  )

  if (!user) {
    return
  }

  const member = computeMemberFromUser(user)

  return member
}

export async function updateMemberBadge(memberId, badgeId) {
  if (badgeId) {
    const existing = await mongo.db.collection('users').findOne(
      {
        badgeId: {$regex: `^${badgeId}$`, $options: 'i'},
        _id: {$ne: memberId}
      }
    )

    if (existing) {
      throw createHttpError(409, {code: ErrorCode.BADGE_ALREADY_ASSIGNED, params: {owner: [existing.firstName, existing.lastName, existing.email && `<${existing.email}>`].filter(Boolean).join(' ')}})
    }
  }

  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {$set: {badgeId: badgeId?.toUpperCase()}}
  )
}

export async function getAllUsers() {
  return mongo.db.collection('users').find({}).toArray()
}

/**
 * Users who are real members, i.e. without the people who only have an onboarding and never purchased
 * (upcoming or not). For listings that mean "people who use the place".
 */
export async function getAllMemberUsers() {
  const users = await getAllUsers()
  if (!users.some(user => user.onboardingAt)) {
    return users
  }

  const withPurchases = await Purchase.getMemberIdsWithPurchases()
  return users.filter(user => !user.onboardingAt || withPurchases.has(user._id))
}

export async function getAllMembers() {
  const [users, withPurchases] = await Promise.all([getAllUsers(), Purchase.getMemberIdsWithPurchases()])
  const purchasesByMember = await Purchase.getMembersPurchases(users.filter(user => user.onboardingAt).map(user => user._id))

  return pMap(users, user => computeMemberFromUser(user, {
    hasPurchases: withPurchases.has(user._id),
    onboardingOrderCount: countOrdersSinceOnboarding(user.onboardingAt, purchasesByMember.get(user._id))
  }), {concurrency: 10})
}

export async function getUserByWordpressId(wordpressId) {
  return mongo.db.collection('users').findOne({wpUserId: wordpressId})
}

export async function getUserByEmail(email) {
  return mongo.db.collection('users').findOne({email})
}

// This function is a "high performance" way to get an user id from an email as needed by probe. To remove when probe will be able to handle user ids.
export async function getUserIdByEmail(email) {
  const user = await mongo.db.collection('users')
    .findOne({email}, {projection: {_id: 1}})

  if (user) {
    return user._id
  }
}

export async function getUserById(id) {
  return mongo.db.collection('users').findOne({_id: id})
}

export async function getMemberById(memberId) {
  const user = await getUserById(memberId)
  const member = await computeMemberFromUser(user, {withAbos: true, withActivity: true})
  member.macAddresses = await Device.getMacAddressesOfMember(memberId)
  return member
}

export async function isMemberAttending(memberId) {
  const user = await getUserById(memberId)
  return Boolean(user?.profile?.heartbeat) && differenceInMinutes(new Date(), new Date(user.profile.heartbeat)) <= Device.LAST_SEEN_DELAY_IN_MIN
}

export async function getCurrentMembers(delayInMinutes = Device.LAST_SEEN_DELAY_IN_MIN) {
  const minHeartbeat = sub(new Date(), {minutes: delayInMinutes}).toISOString()

  const users = await mongo.db.collection('users')
    .find({'profile.heartbeat': {$gt: minHeartbeat}})
    .project({'profile.tickets': 0})
    .toArray()

  return pMap(users, user => computeMemberFromUser(user), {concurrency: 10})
}

export async function getVotingMembers(minActivity = 20) {
  const sixMonthsAgo = sub(new Date(), {months: 6}).toISOString().slice(0, 10)

  const members = await mongo.db.collection('users').aggregate([
    {
      $lookup: {
        from: 'member_activity',
        let: {userId: '$_id'},
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  {$eq: ['$member', '$$userId']},
                  {$gte: ['$date', sixMonthsAgo]}
                ]
              }
            }
          },
          {
            $project: {
              value: {$ifNull: ['$overrideValue', '$value']}
            }
          }
        ],
        as: 'activities'
      }
    },
    {
      $addFields: {
        activity: {$sum: '$activities.value'}
      }
    },
    {
      $match: {
        activity: {$gte: minActivity}
      }
    },
    {
      $project: {
        firstName: 1,
        lastName: 1,
        email: 1,
        activity: 1,
        balance: '$profile.balance'
      }
    },
    {
      $sort: {activity: -1}
    }
  ]).toArray()

  return members
}

export async function recomputeBalance(memberId) {
  const user = await getUserById(memberId)

  if (!user) {
    throw new Error(`User not found: ${memberId}`)
  }

  const memberActivities = await computeMemberActivityCoverage(memberId)
  const balance = await computeBalance(user, memberActivities)

  if (balance !== user.profile.balance) {
    await mongo.db.collection('users').updateOne(
      {_id: memberId},
      {$set: {'profile.balance': balance}}
    )
  }

  return balance
}

export async function syncWithWordpress(memberId) {
  const user = await mongo.db.collection('users').findOne({_id: memberId}, {wpUserId: 1})

  if (!user) {
    throw new Error(`User not found: ${memberId}`)
  }

  if (!user.wpUserId) {
    throw new Error(`User ${memberId} has no wordpress id`)
  }

  const wpUser = await getWpUser(user.wpUserId)

  if (!wpUser) {
    throw new Error(`Unable to sync ${memberId}: WP user ${user.wpUserId} not found`)
  }

  const {
    email,
    first_name: firstName,
    last_name: lastName,
    trialDay,
    onboardingAt,
    acf,
    roles
  } = wpUser

  const {date_naissance: dateNaissance} = acf

  await mongo.db.collection('users').updateOne(
    {_id: memberId},
    {
      $set: {
        email,
        firstName,
        lastName,
        ...(dateNaissance && isValid(dateNaissance) && {
          birthDate: new Date(dateNaissance).toISOString().slice(0, 10)
        }),
        trialDay,
        // Null when there is no onboarding (e.g. cancelled)
        onboardingAt,
        // Mirror of the WordPress-owned options, WordPress stays the source of truth
        wordpressOptions: formatUserOptions(acf),
        // Kept to know whether the admin role can safely be toggled from here
        wordpressRoles: roles,
        'profile.isAdmin': roles.includes('administrator')
      }
    }
  )
}

/**
 * Mirror the WordPress-owned options into our own collection.
 * Only ever called *after* WordPress has accepted the change,
 * so that we never display a value the shop would ignore.
 *
 * @param {string} memberId
 * @param {{canPayByBankTransfer: boolean, isEligibleToReducedRate: boolean, isBlidaResident: boolean}} wordpressOptions
 */
/**
 * Mirror the identity fields owned by WordPress core.
 * Called after WordPress accepted the change, like updateWordpressOptions.
 *
 * @param {string} memberId
 * @param {{firstName: string, lastName: string}} profile
 */
export async function updateMemberProfile(memberId, profile) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {$set: profile}
  )
}

/**
 * Roles between which the admin flag can be toggled from the manager.
 * Restricted to accounts holding exactly one of them: several accounts combine
 * `customer` with another role (`um_member`, `um_coworker`…), and switching
 * those would silently drop the second one.
 */
const TOGGLEABLE_ADMIN_ROLES = new Set(['customer', 'administrator'])

export function isAdminRoleEditable(user) {
  const roles = user.wordpressRoles

  return Boolean(user.wpUserId)
    && Array.isArray(roles)
    && roles.length === 1
    && TOGGLEABLE_ADMIN_ROLES.has(roles[0])
}

/**
 * Mirror the roles owned by WordPress, after it accepted the change.
 *
 * @param {string} memberId
 * @param {string[]} roles
 */
export async function updateMemberRoles(memberId, roles) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {
      $set: {
        wordpressRoles: roles,
        'profile.isAdmin': roles.includes('administrator')
      }
    }
  )
}

export async function updateWordpressOptions(memberId, wordpressOptions) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {
      $set: {
        wordpressOptions,
        // The birth date is also stored at the top level, under the historical
        // name that syncWithWordpress writes and that the API exposes. Without
        // this, it would keep showing the previous value until the next sync.
        ...(isNil(wordpressOptions.birthDate) ? {} : {birthDate: wordpressOptions.birthDate})
      }
    }
  )
}

export async function syncAllWithWordpress(onProgress = () => {}) {
  const memberIds = await mongo.db.collection('users').distinct('_id', {wpUserId: {$ne: null}})

  for (const memberId of memberIds) {
    /* eslint-disable-next-line no-await-in-loop */
    await syncWithWordpress(memberId)
    onProgress(memberId)
  }
}

export async function reconcileWithWordpressId(wpUserId) {
  let user

  // First, check if a member already exists with this wordpress id
  user = await getUserByWordpressId(wpUserId)
  if (user) {
    return user._id
  }

  // Then, retrieve the wordpress user
  const {
    email,
    first_name: firstName,
    last_name: lastName,
    trialDay,
    onboardingAt,
    acf: {date_naissance: birthDate}
  } = await getWpUser(wpUserId)

  // Try to find the user with its wordpress email
  user = await getUserByEmail(email)

  // If the user exists, update its wordpress info
  if (user) {
    await mongo.db.collection('users').updateOne(
      {_id: user._id},
      {
        $set: {
          wpUserId,
          email,
          firstName,
          lastName,
          birthDate,
          trialDay,
          onboardingAt
        }
      }
    )
    return user._id
  }

  // Finally, create a new user
  user = await createUser({wpUserId, firstName, lastName, email, birthDate, trialDay, onboardingAt})
  return user._id
}

/**
 * Create (or match by email) the user of a WordPress account, but only when it has an onboarding.
 * The sync webhook fires for any account edit, and plain WordPress accounts
 * (subscribers, externals…) must not end up here without having had an onboarding or purchased.
 *
 * @param {number} wpUserId
 * @returns {Promise<string|null>} the user id, or null when the account has no onboarding
 */
export async function reconcileOnboardingWithWordpressId(wpUserId) {
  const wpUser = await getWpUser(wpUserId)

  if (!wpUser?.onboardingAt) {
    return null
  }

  return reconcileWithWordpressId(wpUserId)
}

export async function createUser({wpUserId, firstName, lastName, birthDate, email, trialDay, onboardingAt}) {
  const user = {
    _id: nanoid(17),
    wpUserId,
    createdAt: new Date(),
    firstName,
    lastName,
    email,
    birthDate,
    trialDay,
    onboardingAt: onboardingAt ?? null,
    profile: {
      tickets: [],
      abos: [],
      memberships: [],
      isAdmin: false,
      balance: 0,
      heartbeat: null
    }
  }

  await mongo.db.collection('users').insertOne(user)
  return user
}

export async function heartbeatMembers(memberIds, referenceDate, location = null) {
  if (!referenceDate) {
    throw new Error('Missing referenceDate')
  }

  const set = {'profile.heartbeat': referenceDate.toISOString()}

  if (location) {
    set['profile.heartbeatLocation'] = location
  }

  await Promise.all(memberIds.map(async memberId => {
    const userBeforeUpdate = await mongo.db.collection('users').findOneAndUpdate(
      {_id: memberId},
      {$set: set}
    )

    if (userBeforeUpdate.value) {
      notifyUserOnArrival(userBeforeUpdate.value, referenceDate)
    }
  }))
}

/**
 * Remember (once a day) that the member called the API from a coworking place's network
 */
export async function markSeenOnPremise(memberId, referenceDate = new Date()) {
  await mongo.db.collection('users').updateOne(
    {_id: memberId, 'profile.onPremiseIpSeenAt': {$not: {$gte: startOfDay(referenceDate).toISOString()}}},
    {$set: {'profile.onPremiseIpSeenAt': referenceDate.toISOString()}}
  )
}

const UNDETECTED_DEVICES_GRACE_DELAY_IN_MIN = 30 // Let the MAC address scanner detect the member first

/**
 * Remind members seen on premise through the API today
 * but whose devices have not been detected, to update them
 */
export async function remindMembersWithUndetectedDevices(now = new Date()) {
  const todayStart = startOfDay(now).toISOString()

  const users = await mongo.db.collection('users').find({
    'profile.onPremiseIpSeenAt': {
      $gte: todayStart,
      $lte: sub(now, {minutes: UNDETECTED_DEVICES_GRACE_DELAY_IN_MIN}).toISOString()
    },
    'profile.heartbeat': {$not: {$gte: todayStart}},
    'profile.undetectedDevicesReminderSentAt': {$not: {$gte: todayStart}} // At most once a day
  }).toArray()

  for (const user of users) {
    // Marked before sending, so that a failing email is not retried every run
    // eslint-disable-next-line no-await-in-loop
    await mongo.db.collection('users').updateOne(
      {_id: user._id},
      {$set: {'profile.undetectedDevicesReminderSentAt': now.toISOString()}}
    )

    // eslint-disable-next-line no-await-in-loop
    await sendMail(renderUndetectedDevices(user), [user.email]).catch(error => {
      notifyOnSignal(`Impossible de notifier ${user.email} pour ses appareils non détectés :\n${error.message}`)
        .catch(notifyError => {
          // Don't throw an error if the notification failed
          console.debug('Unable to notify about undetected devices email notification', notifyError)
        })
    })
  }
}

/* Helpers */

export function computeLastMembership(memberships) {
  const lastMembership = maxBy(memberships, 'membershipStart')

  if (lastMembership) {
    const endDate = computeMembershipEndDate(lastMembership.membershipStart)
    return endDate.slice(0, 4)
  }

  return null
}

export function computeMembershipOk(lastMembership) {
  const now = new Date()
  const currentYear = now.toISOString().slice(0, 4)

  return Boolean(lastMembership && lastMembership >= currentYear)
}

export async function computeMemberFromUser(user, options = {}) {
  const {withAbos, withActivity} = options
  const today = (new Date()).toISOString().slice(0, 10)

  const [activeSubscriptions, memberships, memberActivity, subscriptions] = await Promise.all([
    Subscription.findActiveSubscriptionsByDate(today, user._id),
    getMemberMemberships(user._id),
    withActivity ? Activity.getMemberRawActivity(user._id) : undefined,
    withAbos ? Subscription.getMemberSubscriptions(user._id) : undefined
  ])

  // Only people with an onboarding expose hasPurchases: skip the lookup for everyone else.
  let {hasPurchases} = options
  if (hasPurchases === undefined && user.onboardingAt) {
    const withPurchases = await Purchase.getMemberIdsWithPurchases()
    hasPurchases = withPurchases.has(user._id)
  }

  let {onboardingOrderCount} = options
  if (onboardingOrderCount === undefined && user.onboardingAt) {
    const purchasesByMember = await Purchase.getMembersPurchases([user._id])
    onboardingOrderCount = countOrdersSinceOnboarding(user.onboardingAt, purchasesByMember.get(user._id))
  }

  return buildMember(user, {activeSubscriptions, memberships, memberActivity, subscriptions, hasPurchases, onboardingOrderCount})
}

/**
 * Same as computeMemberFromUser() without options, for many members at once,
 * with a constant number of queries.
 *
 * @returns {Promise<Map<string, Object>>} members by id (unknown ids are omitted).
 */
export async function computeMembersByIds(memberIds) {
  if (memberIds.length === 0) {
    return new Map()
  }

  const today = (new Date()).toISOString().slice(0, 10)
  const [users, activeSubscriptions, memberships] = await Promise.all([
    mongo.db.collection('users').find({_id: {$in: memberIds}}).toArray(),
    mongo.db.collection('subscriptions').find({
      memberId: {$in: memberIds},
      startDate: {$lte: today},
      endDate: {$gte: today}
    }).toArray(),
    getMembersMemberships(memberIds)
  ])

  const activeSubscriptionsByMember = groupBy(activeSubscriptions, 'memberId')
  const membershipsByMember = groupBy(memberships, 'memberId')

  // People with an onboarding need hasPurchases in buildMember: one more query, only when needed.
  const withPurchases = users.some(user => user.onboardingAt) ? await Purchase.getMemberIdsWithPurchases() : new Set()

  return new Map(users.map(user => [
    user._id,
    buildMember(user, {
      activeSubscriptions: activeSubscriptionsByMember[user._id] ?? [],
      memberships: membershipsByMember[user._id] ?? [],
      hasPurchases: withPurchases.has(user._id)
    })
  ]))
}

/**
 * Build a member from its user and already fetched related data.
 * Pure: activity and subscriptions details are only added when given.
 * `hasPurchases` (any ticket, subscription or membership) is mandatory for a user with an onboarding:
 * callers must compute it, there is no silent default.
 */
export function buildMember(user, {activeSubscriptions, memberships, memberActivity, subscriptions, hasPurchases, onboardingOrderCount}) {
  if (user.onboardingAt && typeof hasPurchases !== 'boolean') {
    throw new TypeError('buildMember: hasPurchases must be computed for a user with an onboarding')
  }

  const today = (new Date()).toISOString().slice(0, 10)

  const member = {
    _id: user._id,
    created: user.createdAt,
    wpUserId: user.wpUserId,
    firstName: user.firstName,
    lastName: user.lastName,
    birthDate: user.birthDate,
    email: user.email,
    badgeId: user.badgeId,
    // Onboarding booked on "rejoindre" (a Date, serialised as ISO 8601)
    onboardingAt: user.onboardingAt ?? null,
    // The onboarding was confirmed as carried out from the manager (a purchase also implies it: see the manager)
    onboardingDone: Boolean(user.onboardingDone),
    // Whether the person ever purchased (ticket, subscription or membership, before or after the onboarding):
    // always a boolean with an onboarding, null without one.
    hasPurchases: user.onboardingAt ? hasPurchases : null,
    // Orders placed since the onboarding (see countOrdersSinceOnboarding), null without an onboarding or when callers do not tell
    onboardingOrderCount: onboardingOrderCount ?? null,
    isAdmin: user.profile.isAdmin,
    locale: user.profile.locale ?? null,
    // Whether the admin flag can be toggled from here, or only in WordPress
    isAdminEditable: isAdminRoleEditable(user),
    balance: user.profile.balance,
    lastSeen: user.profile.heartbeat,
    location: user.profile.heartbeatLocation,
    picture: buildPictureUrl(user.wpUserId),
    thumbnail: buildPictureUrl(user.wpUserId, 'thumbnail'),
    polaroid: buildPolaroidUrl(user.wpUserId, 'big'),
    // Stored in WordPress, mirrored here on sync. Clients do not need to know:
    // PUT /api/members/:userId writes each attribute wherever it belongs.
    // `birthDate` above comes from the same mirror, under its historical name.
    canPayByBankTransfer: Boolean(user.wordpressOptions?.canPayByBankTransfer),
    isEligibleToReducedRate: Boolean(user.wordpressOptions?.isEligibleToReducedRate),
    isBlidaResident: Boolean(user.wordpressOptions?.isBlidaResident),
    isBoardCandidate: Boolean(user.wordpressOptions?.isBoardCandidate),
    polaroidName: user.wordpressOptions?.polaroidName ?? '',
    polaroidDescription: user.wordpressOptions?.polaroidDescription ?? '',
    legalStatus: user.wordpressOptions?.legalStatus ?? '',
    activityType: user.wordpressOptions?.activityType ?? '',
    attending: differenceInMinutes(new Date(), new Date(user.profile.heartbeat)) <= Device.LAST_SEEN_DELAY_IN_MIN
  }

  member.activeSubscriptions = activeSubscriptions.map(s => Subscription.formatSubscription(s))
  member.hasActiveSubscription = activeSubscriptions.length > 0

  const lastMembershipYear = computeLastMembership(memberships)
  member.lastMembership = lastMembershipYear
  const isMembershipOk = computeMembershipOk(lastMembershipYear)
  member.membershipOk = isMembershipOk

  if (memberActivity) {
    const sixMonthsAgo = sub(new Date(), {months: 6}).toISOString().slice(0, 10)

    const sixMonthsActivity = chain(memberActivity)
      .filter(a => a.date >= sixMonthsAgo)
      .sumBy(a => a.overrideValue ?? a.value)
      .value()

    member.activity = sixMonthsActivity
    member.activeUser = sixMonthsActivity >= 20

    const totalActivity = sumBy(memberActivity, a => a.overrideValue ?? a.value)

    member.totalActivity = totalActivity
    member.presencesConso = totalActivity
    member.presencesJours = memberActivity.length
    member.trustedUser = totalActivity >= 10
  }

  if (subscriptions) {
    member.abos = subscriptions.map(s => ({
      purchaseDate: s.purchased,
      aboStart: s.started,
      aboEnd: s.ended,
      current: today >= s.started && today <= s.ended
    }))

    const lastSubscription = maxBy(subscriptions, 'ended')
    if (today <= lastSubscription?.ended) {
      member.lastAboEnd = lastSubscription.ended
    }
  }

  return member
}

/**
 * Notify if the user is arriving
 * and has no more tickets
 * and has no ongoing subscription
 * and is missing a membership
 */
async function notifyUserOnArrival(user, newHeartbeat) {
  const previousHeartbeat = new Date(user.profile.heartbeat)
  const isArriving = !isSameDay(previousHeartbeat, newHeartbeat)

  if (isArriving) {
    // Verify and notify if the user balance is depleted
    notifyDepletedBalance(user, newHeartbeat).catch(error => {
      notifyOnSignal(`Impossible de notifier ${user.email} pour son solde insuffisant :\n${error.message}`)
        .catch(notifyError => {
          // Don't throw an error if the notification failed
          console.debug('Unable to notify about depleted balance email notification', notifyError)
        })
    })

    // Verify and notify if the user is missing a membership
    notifyMissingMembership(user).catch(error => {
      notifyOnSignal(`Impossible de notifier ${user.email} pour son adhésion manquante :\n${error.message}`)
        .catch(notifyError => {
          // Don't throw an error if the notification failed
          console.debug('Unable to notify about missing membership email notification', notifyError)
        })
    })
  }
}

async function notifyDepletedBalance(user, newHeartbeat) {
  const isBalanceDepleted = user.profile.balance <= 0
  if (isBalanceDepleted) {
    // Check if there is a ongoing subscription
    const newHeartbeatDate = new Date(newHeartbeat).toISOString().slice(0, 10)
    const activeSubscriptions = await Subscription.findActiveSubscriptionsByDate(newHeartbeatDate, user._id)
    const hasActiveSubscription = activeSubscriptions.length > 0

    if (!hasActiveSubscription) {
      const depletedBalanceEmail = await renderDepletedBalance(user)
      await sendMail(depletedBalanceEmail, [user.email])
    } else if (user.profile.balance < 0) { // User needs to settle its debt
      const settleBalanceDebtEmail = await renderSettleBalanceDebt(user)
      await sendMail(settleBalanceDebtEmail, [user.email])
    }
  }
}

async function notifyMissingMembership(user) {
  const memberships = await getMemberMemberships(user._id)
  const lastMembershipYear = computeLastMembership(memberships)
  const isMembershipOk = computeMembershipOk(lastMembershipYear)
  if (!isMembershipOk) {
    const missingMembershipEmail = await renderMissingMembership(user)
    // Send a notification email
    await sendMail(
      missingMembershipEmail,
      [user.email]
    )
  }
}

export function computeMemberCapabilitiesFromUser(member, user) {
  const defaultCapabilities = ['UNLOCK_GATE', 'PARKING_ACCESS', 'WIFI_CREDENTIALS_ACCESS', 'AIR_CONDITIONING_ACCESS']

  if (member.trustedUser) {
    defaultCapabilities.push('UNLOCK_DECK_DOOR', 'KEYS_ACCESS')
  }

  if (member.isAdmin) {
    defaultCapabilities.push('STORAGE_KEYS_ACCESS')
  }

  return {
    ...Object.fromEntries(defaultCapabilities.map(cap => [cap, true])),
    ...user.capabilities
  }
}

export async function updateMemberCapabilities(memberId, capabilities) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {
      $set: {
        capabilities
      }
    }
  )
}

/**
 * Expose member fields to other non-admin members
 */
export function exposeMemberToOthers(member) {
  return {
    _id: member._id,
    firstName: member.firstName,
    lastName: member.lastName,
    created: member.created,
    picture: member.picture,
    thumbnail: member.thumbnail,
    polaroid: member.polaroid,
    lastSeen: member.lastSeen,
    location: member.location,
    attending: member.attending,

    // TODO: remove once most of users have updated their mobile app
    balance: 1,
    membershipOk: true
  }
}

/**
 * Anonymise member fields to be used in public API
 */
export function anonymizeMember(member) {
  const today = formatDate(new Date())

  return {
    lastSeen: member.lastSeen,
    location: member.location,
    attending: member.attending,
    // Randomize names each day
    firstName: getRandomFirstname(member.firstName + today),
    lastName: getRandomLastname(member.lastName + today),
    // Only expose the year
    created: setYear(new Date('1970-01-02'), member.created.getFullYear()).toISOString(),
    // Default picture as polaroid
    polaroid: getAnonymousPictureUrl(),

    // TODO: remove once most of users have updated their mobile app
    balance: 1,
    membershipOk: true
  }
}

/**
 * Compute how each activity day of a single member is covered (subscription, tickets or debt).
 * Pure: it only relies on the given data, so it can be used for one member or in bulk.
 *
 * @param {Object} data
 * @param {Array} data.rawActivity Member raw activities.
 * @param {Array} data.subscriptions Member formatted subscriptions.
 * @param {Array} data.ticketsOrders Member formatted tickets orders.
 * @returns the member activity with coverage, sorted by date.
 */
export function computeActivityCoverage({rawActivity, subscriptions, ticketsOrders}) {
  // Sort tickets and activity to get the older ones first
  // to be in line with FIFO consumption (copies: consumption mutates the tickets list)
  const sortedTicketsOrders = [...ticketsOrders].sort((a, b) => new Date(a.purchased) - new Date(b.purchased))
  const sortedActivity = [...rawActivity].sort((a, b) => a.date.localeCompare(b.date))

  const activityWithCoverage = sortedActivity.map(a => {
    const duration = a.overrideValue ?? a.value

    // Find a subscription that covers this date
    // Dates are ISO strings (YYYY-MM-DD): comparing them as strings is much faster than parsing them
    const coveredBySubscriptions = subscriptions.filter(s => s.started <= a.date && a.date <= s.ended)
    if (coveredBySubscriptions.length > 0) {
      const subscriptionActivity = {
        type: 'subscription',
        date: a.date,
        value: duration,
        coverage: {
          subscriptions: coveredBySubscriptions
        }
      }
      return subscriptionActivity
    }

    // Otherwise consume tickets
    const ticketActivity = consumeTicketsByActivity(sortedTicketsOrders, {
      type: 'ticket',
      date: a.date,
      value: duration,
      coverage: {
        tickets: {
          count: 0,
          amount: 0,
          byPrice: []
        },
        debt: {
          value: duration,
          amount: duration * Ticket.MISSING_TICKET_PRICE_IN_EUR
        }
      }
    })

    return ticketActivity
  })

  return activityWithCoverage
}

export async function computeMemberActivityCoverage(memberId) {
  const [rawActivity, subscriptions, ticketsOrders] = await Promise.all([
    Activity.getMemberRawActivity(memberId),
    Subscription.getMemberSubscriptions(memberId),
    Ticket.getMemberTickets(memberId)
  ])

  return computeActivityCoverage({rawActivity, subscriptions, ticketsOrders})
}

/**
 * Same as computeMemberActivityCoverage() for many members at once,
 * with a constant number of queries.
 *
 * @returns {Promise<Map<string, Array>>} activity with coverage by member id.
 */
export async function computeMembersActivityCoverage(memberIds) {
  if (memberIds.length === 0) {
    return new Map()
  }

  const [rawActivity, subscriptions, ticketsOrders] = await Promise.all([
    Activity.getMembersRawActivity(memberIds),
    Subscription.getMembersSubscriptions(memberIds),
    Ticket.getMembersTickets(memberIds)
  ])

  const rawActivityByMember = groupBy(rawActivity, 'member')
  const subscriptionsByMember = groupBy(subscriptions, 'memberId')
  const ticketsOrdersByMember = groupBy(ticketsOrders, 'memberId')

  const coverageByMember = new Map()
  for (const memberId of memberIds) {
    const activityWithCoverage = computeActivityCoverage({
      rawActivity: rawActivityByMember[memberId] ?? [],
      subscriptions: subscriptionsByMember[memberId] ?? [],
      ticketsOrders: ticketsOrdersByMember[memberId] ?? []
    })
    coverageByMember.set(memberId, activityWithCoverage)
  }

  return coverageByMember
}

/**
 * Add consumed tickets to a breakdown by unit price, without mutating it.
 *
 * @param {Array} byPrice Breakdown of consumed tickets, each with price, count and amount.
 * @param {number} price Unit price of the consumed tickets in euro.
 * @param {number} count Number of consumed tickets.
 * @returns a new breakdown including the consumed tickets.
 */
function addToTicketsByPrice(byPrice = [], price, count) {
  const existing = byPrice.find(b => b.price.toFixed(2) === price.toFixed(2))
  if (existing) {
    return byPrice.map(b => b === existing ? {...b, count: b.count + count, amount: b.amount + (count * price)} : b)
  }

  return [...byPrice, {price, count, amount: count * price}]
}

/**
 * Recursively consume ticket orders
 * with the given activity.
 *
 * @param {Array} tickets Array of tickets, each with unitAmount and any count value. The array will be mutated (tickets are consumed and may be modified).
 * @param {Object} activity Single activity to consume tickets for, with a debt to pay.
 * @returns the activity with coverage updated.
 */
function consumeTicketsByActivity(tickets, activity) {
  if (tickets.length === 0) {
    return activity
  }

  const remainingDebt = activity.coverage.debt?.value
  if (!remainingDebt) {
    return {
      ...activity,
      coverage: {
        ...activity.coverage,
        debt: null // Clear debt
      }
    }
  }

  const ticket = tickets.shift()
  if (ticket.count >= remainingDebt) {
    // Ticket can cover the full activity
    if (ticket.count > remainingDebt) {
      // Put back the remaining part of the ticket
      tickets.unshift({
        ...ticket,
        count: ticket.count - remainingDebt
      })
    }

    return {
      ...activity,
      coverage: {
        ...activity.coverage,
        tickets: {
          count: (activity.coverage.tickets.count ?? 0) + remainingDebt,
          amount: (activity.coverage.tickets.amount ?? 0) + (remainingDebt * ticket.unitAmount),
          byPrice: addToTicketsByPrice(activity.coverage.tickets.byPrice, ticket.unitAmount, remainingDebt)
        },
        debt: null // Clear debt
      }
    }
  }

  // Ticket can only cover part of the activity
  const remainingActivity = {
    ...activity,
    coverage: {
      ...activity.coverage,
      tickets: {
        count: (activity.coverage.tickets.count ?? 0) + ticket.count,
        amount: (activity.coverage.tickets.amount ?? 0) + (ticket.count * ticket.unitAmount),
        byPrice: addToTicketsByPrice(activity.coverage.tickets.byPrice, ticket.unitAmount, ticket.count)
      },
      // Reduce the remaining debt
      debt: {
        value: remainingDebt - ticket.count,
        amount: (remainingDebt - ticket.count) * Ticket.MISSING_TICKET_PRICE_IN_EUR
      }
    }
  }

  return consumeTicketsByActivity(tickets, remainingActivity)
}
