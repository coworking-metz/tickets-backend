import {isAfter, isValid, isWithinInterval, parseISO, sub} from 'date-fns'
import {chain, groupBy, isEqual, isNil, keyBy, xor} from 'lodash-es'

import cache from './util/cache.js'
import {createFlag, getFlagResponse} from './util/flags.js'
import mongo from './util/mongo.js'

import createHttpError from 'http-errors'
import {parseFromTo} from './dates.js'
import * as Activity from './models/activity.js'
import * as Audit from './models/audit.js'
import * as Device from './models/device.js'
import * as Member from './models/member.js'
import * as Membership from './models/membership.js'
import * as Purchase from './models/purchase.js'
import * as Subscription from './models/subscription.js'
import * as Ticket from './models/ticket.js'
import * as Nomad from './models/nomad.js'
import * as Onboarding from './models/onboarding.js'
import * as OrderSync from './models/order-sync.js'
import * as Wordpress from './util/wordpress.js'
import {isMacAddress, isValidDateOrPeriod} from './util/tools.js'

function formatDate(date) {
  return date.toISOString().slice(0, 10)
}

export async function coworkersNow(req, res) {
  const userDefinedDelay = Number.parseInt(req.query.delay, 10)

  if ('delay' in req.query && (!userDefinedDelay || userDefinedDelay < 0)) {
    return res.sendStatus(400)
  }

  const delay = userDefinedDelay || 10
  const dateToCompare = sub(new Date(), {minutes: delay}).toISOString()

  const count = await mongo.db.collection('users').count({
    'profile.heartbeat': {$gt: dateToCompare}
  })
  res.json(count)
}

export async function getAllMembers(req, res) {
  const members = await Member.getAllMembers()
  res.send(members)
}

/**
 * Nomad days of a period (default: today), one entry per day with who comes.
 * GET /api/nomads?from=YYYY-MM-DD&to=YYYY-MM-DD
 */
export async function getNomads(req, res) {
  const today = Nomad.todayInParis()
  const {from = today, to = from} = req.query

  if (!isValidDateOrPeriod(from) || !isValidDateOrPeriod(to) || from > to) {
    throw createHttpError(400, 'Invalid date range ' + from + ' => ' + to)
  }

  res.send(await Nomad.getNomadDays(from, to))
}

export async function getNomadsToday(req, res) {
  res.send(await Nomad.getNomadDaysOfDay())
}

export async function getOnboardingsToday(req, res) {
  res.send(await Onboarding.getOnboardingsOfDay())
}

export async function getMemberInfos(req, res) {
  const member = await Member.getMemberById(req.rawUser._id)
  res.send(member)
}

export async function getMemberActivityCoverage(req, res) {
  const activityWithCoverage = await Member.computeMemberActivityCoverage(req.rawUser._id)
  res.send(activityWithCoverage)
}

export async function addMemberActivity(req, res) {
  const {userId} = req.params
  const {value, comment, date} = req.body

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  const previousActivity = await Activity.getMemberActivityByDate(userId, date)
  if (previousActivity) {
    throw createHttpError(409, `Activity for this date ${date} already exists`)
  }

  const createdActivity = await Activity.updateMemberActivity(userId, date, value)

  Audit.logAuditTrail(req.user, 'MEMBER_ACTIVITY_ADD', {
    memberId: userId,
    activity: createdActivity,
    comment
  })

  // Mise à jour de la balance de tickets
  await Member.recomputeBalance(userId)

  res.send(createdActivity)
}

export async function updateMemberActivity(req, res) {
  const {date, userId} = req.params
  const {value: overrideValue, comment} = req.body

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  const previousActivity = await Activity.getMemberActivityByDate(userId, date)
  if (!previousActivity) {
    throw createHttpError(404, `No activity for this date ${date}`)
  }

  const updatedActivity = await Activity.updateMemberActivity(userId, date, previousActivity.value, overrideValue)

  Audit.logAuditTrail(req.user, 'MEMBER_ACTIVITY_UPDATE', {
    memberId: userId,
    activity: updatedActivity,
    previousActivity,
    comment
  })

  // Mise à jour de la balance de tickets
  await Member.recomputeBalance(userId)

  res.send(updatedActivity)
}

export async function getMemberSubscriptions(req, res) {
  const subscriptions = await Subscription.getMemberSubscriptions(req.rawUser._id)
  const memberActivity = await Activity.getMemberRawActivity(req.rawUser._id)
  const subscriptionsWithActivity = subscriptions.map(subscription => {
    const activitiesCoveredBySubscription = memberActivity
      .filter(a => isWithinInterval(parseISO(a.date), {
        start: parseISO(subscription.started),
        end: parseISO(subscription.ended)
      }))

    const totalActivityWithinSubscription = activitiesCoveredBySubscription
      .reduce((acc, a) => acc + a.value, 0)

    // Member could have spent 10 tickets for the same amount IN THEORY
    const savingsOverTickets = (totalActivityWithinSubscription - 10) * (subscription.amount / 10)

    return {
      ...subscription,
      activityCount: totalActivityWithinSubscription,
      // Number of times the member attended the working space
      attendanceCount: activitiesCoveredBySubscription.length,
      savingsOverTickets
    }
  })

  res.send(subscriptionsWithActivity)
}

export async function addMemberSubscription(req, res) {
  const memberId = req.rawUser._id
  const {started, orderReference, comment, amount, purchased, ended} = req.body
  if (!isValid(new Date(started))) {
    throw createHttpError(400, `Invalid start date ${started}`)
  }

  if (!isValid(new Date(ended))) {
    throw createHttpError(400, `Invalid end date ${ended}`)
  }

  if (isAfter(new Date(started), new Date(ended))) {
    throw createHttpError(400, `Start date ${started} should be before end date ${ended}`)
  }

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  const startDate = new Date(started).toISOString().slice(0, 10)
  const endDate = new Date(ended).toISOString().slice(0, 10)

  const insertedSubscription = await Subscription.addSubscriptionToMember(
    memberId,
    startDate,
    endDate,
    {
      price: amount,
      orderReference,
      productType: 'subscription',
      purchaseDate: purchased
    }
  )

  // TODO: remove this legacy update once "abos" has been removed from the users collection
  await Subscription.addSubscriptionsToMemberLegacy(
    memberId,
    purchased,
    startDate,
    1
  ).catch(() => {
    // Ignore errors here - this is just for legacy data consistency
  })

  const formattedSubscription = Subscription.formatSubscription(insertedSubscription)

  Audit.logAuditTrail(req.user, 'MEMBER_SUBSCRIPTION_ADD', {
    memberId,
    subscriptionId: insertedSubscription._id,
    startDate: insertedSubscription.startDate,
    subscription: formattedSubscription,
    comment
  })

  res.send(formattedSubscription)
}

export async function updateMemberSubscription(req, res) {
  const memberId = req.rawUser._id
  const subscriptions = await Subscription.getMemberSubscriptions(memberId)

  const {subscriptionId} = req.params
  const subscription = subscriptions.find(subscription => subscription._id === subscriptionId)

  if (!subscription) {
    throw createHttpError(404, `Subscription ${subscriptionId} not found`)
  }

  const {comment, amount, orderReference, purchased, started, ended} = req.body
  if (!isValid(new Date(started))) {
    throw createHttpError(400, `Invalid start date ${started}`)
  }

  if (!isValid(new Date(ended))) {
    throw createHttpError(400, `Invalid end date ${ended}`)
  }

  if (isAfter(new Date(started), new Date(ended))) {
    throw createHttpError(400, `Start date ${started} should be before end date ${ended}`)
  }

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  const startDate = new Date(started).toISOString().slice(0, 10)
  const endDate = new Date(ended).toISOString().slice(0, 10)

  const updatedSubscription = await Subscription.updateSubscription(subscriptionId, {
    startDate,
    endDate,
    price: amount,
    orderReference,
    purchaseDate: purchased
  })
  const formattedSubscription = Subscription.formatSubscription(updatedSubscription)

  // TODO: remove this legacy update once "abos" has been removed from the users collection
  await Subscription.updateAboStartDateInUserLegacy(
    memberId,
    subscription.started,
    updatedSubscription.startDate
  ).catch(() => {
    // Ignore errors here - this is just for legacy data consistency
  })

  Audit.logAuditTrail(req.user, 'MEMBER_SUBSCRIPTION_UPDATE', {
    memberId,
    subscriptionId,
    startDate: updatedSubscription.startDate,
    previousStartDate: subscription.started,
    subscription: formattedSubscription,
    previousSubscription: subscription,
    comment
  })

  await Member.recomputeBalance(memberId)

  res.send(formattedSubscription)
}

export async function removeMemberSubscription(req, res) {
  const memberId = req.rawUser._id
  const subscriptions = await Subscription.getMemberSubscriptions(memberId)

  const {subscriptionId} = req.params
  const subscription = subscriptions.find(subscription => subscription._id === subscriptionId)

  if (!subscription) {
    throw createHttpError(404, `Subscription ${subscriptionId} not found`)
  }

  const {comment} = req.body
  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  await Subscription.removeSubscription(subscriptionId)
  Audit.logAuditTrail(req.user, 'MEMBER_SUBSCRIPTION_REMOVE', {
    memberId,
    subscriptionId,
    subscription,
    comment
  })

  await Member.recomputeBalance(memberId)
  res.status(204).send()
}

export async function getMemberTicketsOrders(req, res) {
  const tickets = await Ticket.getMemberTickets(req.rawUser._id)
  res.send(tickets)
}

export async function addMemberTicketsOrder(req, res) {
  const memberId = req.rawUser._id
  const {count, orderReference, comment, amount, purchased} = req.body

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  if (isNil(count) || count < 0) {
    throw createHttpError(400, 'Invalid count')
  }

  const [insertedTicketOrder] = await Ticket.addTicketsToMember(memberId, count, {
    price: amount,
    orderReference,
    productType: 'ticketsFromManager',
    purchaseDate: formatDate(new Date())
  })

  Audit.logAuditTrail(req.user, 'MEMBER_TICKET_ADD', {
    memberId,
    ticketId: insertedTicketOrder._id,
    count,
    comment
  })

  await Member.recomputeBalance(memberId)

  res.send(insertedTicketOrder)
}

export async function updateMemberTicketsOrder(req, res) {
  const memberId = req.rawUser._id
  const tickets = await Ticket.getMemberTickets(memberId)

  const {ticketId} = req.params
  const ticket = tickets.find(ticket => ticket._id === ticketId)

  if (!ticket) {
    throw createHttpError(404, `Ticket ${ticketId} not found`)
  }

  const {count, amount, orderReference, comment, purchased} = req.body
  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  if (isNil(count) || count < 0) {
    throw createHttpError(400, 'Invalid count')
  }

  const updatedTicket = await Ticket.updateTicket(ticketId, {
    ticketsQuantity: count,
    price: amount,
    orderReference,
    purchaseDate: purchased
  })
  const formattedTicket = Ticket.formatTicket(updatedTicket)

  Audit.logAuditTrail(req.user, 'MEMBER_TICKET_UPDATE', {
    memberId,
    ticketId,
    count: formattedTicket.count,
    previousCount: ticket.count,
    ticket: formattedTicket,
    previousTicket: ticket,
    comment
  })

  await Member.recomputeBalance(memberId)

  res.send(formattedTicket)
}

export async function removeMemberTicketsOrder(req, res) {
  const memberId = req.rawUser._id
  const ticketsOrders = await Ticket.getMemberTickets(memberId)

  const {ticketId} = req.params
  const ticketsOrder = ticketsOrders.find(ticket => ticket._id === ticketId)

  if (!ticketsOrder) {
    throw createHttpError(404, `Tickets order ${ticketId} not found`)
  }

  const {comment} = req.body
  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  await Ticket.removeTicket(ticketId)
  Audit.logAuditTrail(req.user, 'MEMBER_TICKET_REMOVE', {
    memberId,
    ticketId,
    ticketsOrder,
    comment
  })

  await Member.recomputeBalance(memberId)
  res.status(204).send()
}

export async function getMemberMemberships(req, res) {
  const memberships = await Membership.getMemberMemberships(req.rawUser._id)
  res.send(memberships)
}

export async function addMemberMembership(req, res) {
  const memberId = req.rawUser._id
  const {membershipStart, orderReference, comment, amount, purchased} = req.body

  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  const newMembershipYear = new Date(membershipStart).getFullYear()
  const memberships = await Membership.getMemberMemberships(memberId)
  const existingMembership = memberships
    .find(m => new Date(m.membershipStart).getFullYear() === newMembershipYear)

  if (existingMembership) {
    throw createHttpError(400, `Membership already exists for year ${newMembershipYear}`)
  }

  const [insertedMembership] = await Membership.addMembershipToMember(memberId, membershipStart, {
    price: amount,
    orderReference,
    productType: 'membership',
    purchaseDate: purchased
  })
  const formattedMembership = Membership.formatMembership(insertedMembership)

  Audit.logAuditTrail(req.user, 'MEMBER_MEMBERSHIP_ADD', {
    memberId,
    membershipId: insertedMembership._id,
    orderReference,
    membershipStart,
    membership: formattedMembership,
    comment
  })

  res.send(formattedMembership)
}

export async function updateMemberMembership(req, res) {
  const memberId = req.rawUser._id
  const memberships = await Membership.getMemberMemberships(memberId)

  const {membershipId} = req.params
  const membership = memberships.find(m => m._id === membershipId)

  if (!membership) {
    throw createHttpError(404, `Membership ${membershipId} not found`)
  }

  const {membershipStart, comment, amount, orderReference, purchased} = req.body
  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  if (!purchased) {
    throw createHttpError(400, 'Missing purchase date')
  }

  if (isNil(amount) || amount < 0) {
    throw createHttpError(400, 'Invalid amount')
  }

  const newMembershipYear = new Date(membershipStart).getFullYear()
  const existingMembership = memberships
    .filter(m => m._id !== membershipId)
    .find(m => new Date(m.membershipStart).getFullYear() === newMembershipYear)
  if (existingMembership) {
    throw createHttpError(400, `Membership already exists for year ${newMembershipYear}`)
  }

  const updatedMembership = await Membership.updateMembership(membershipId, {
    membershipStart,
    price: amount,
    orderReference,
    purchaseDate: purchased
  })
  const formattedMembership = Membership.formatMembership(updatedMembership)

  Audit.logAuditTrail(req.user, 'MEMBER_MEMBERSHIP_UPDATE', {
    memberId,
    membershipId,
    membershipStart: formattedMembership.membershipStart,
    previousMembershipStart: membership.membershipStart,
    membership: formattedMembership,
    previousMembership: membership,
    comment
  })

  res.send(formattedMembership)
}

export async function removeMemberMembership(req, res) {
  const memberId = req.rawUser._id
  const memberships = await Membership.getMemberMemberships(memberId)

  const {membershipId} = req.params
  const membership = memberships.find(m => m._id === membershipId)
  if (!membership) {
    throw createHttpError(404, `Membership ${membershipId} not found`)
  }

  const {comment} = req.body
  if (!comment) {
    throw createHttpError(400, 'Missing comment')
  }

  await Membership.removeMembership(membershipId)
  Audit.logAuditTrail(req.user, 'MEMBER_MEMBERSHIP_REMOVE', {
    memberId,
    membershipId,
    membership,
    comment
  })

  res.status(204).send()
}

export async function updateMemberMacAddresses(req, res) {
  const memberId = req.rawUser._id
  const previousMacAddresses = await Device.getMacAddressesOfMember(memberId)
  const macAddresses = await Device.assignMacAddressesToMember(memberId, req.body)

  if (xor(previousMacAddresses, macAddresses).length > 0) {
    Audit.logAuditTrail(req.user, 'MEMBER_MAC_ADDRESSES_UPDATE', {
      memberId,
      previousMacAddresses,
      macAddresses
    })
  }

  res.send(macAddresses)
}

export async function getMemberDevices(req, res) {
  const devices = await Device.getMemberDevices(req.rawUser._id)
  res.send(devices)
}

/**
 * Values allowed for the member attributes backed by a closed list.
 * They are defined in WordPress and cached here, so that clients can build their
 * dropdowns without knowing where the list comes from, and without paying a
 * WordPress round-trip on every request.
 *
 * The shared cache is used rather than a module variable: it survives a restart,
 * and it can be emptied from the manager if the list has to be picked up again
 * before the end of the TTL.
 */
const MEMBER_ATTRIBUTES_CACHE_KEY = 'MEMBER_ATTRIBUTES'
const MEMBER_ATTRIBUTES_TTL_IN_MS = 24 * 60 * 60 * 1000

export async function getMemberAttributes(req, res) {
  let memberAttributes = await cache.get(MEMBER_ATTRIBUTES_CACHE_KEY)

  if (!memberAttributes || Date.now() - memberAttributes.fetchedAt > MEMBER_ATTRIBUTES_TTL_IN_MS) {
    memberAttributes = {
      fetchedAt: Date.now(),
      choices: await Wordpress.getUserOptionsChoices()
    }

    await cache.set(MEMBER_ATTRIBUTES_CACHE_KEY, memberAttributes)
  }

  res.send(memberAttributes.choices)
}

/**
 * Write the onboarding date of a member to WordPress, then mirror it on our side.
 * Fills `previous` and `current` for the audit trail of the caller.
 *
 * @returns {Promise<boolean>} whether the onboarding changed
 */
async function updateOnboardingDate({user, onboardingAt, previous, current}) {
  if (!user.wpUserId) {
    throw createHttpError(409, 'Ce membre n\'a pas de compte WordPress associé')
  }

  const previousOnboardingAt = user.onboardingAt ?? null

  if (Onboarding.isSameOnboardingDate(onboardingAt, previousOnboardingAt)) {
    return false
  }

  let storedOnboardingAt

  try {
    storedOnboardingAt = await Wordpress.updateUserOnboarding(user.wpUserId, onboardingAt)
  } catch (error) {
    // When we cannot tell whether WordPress applied the change, resync our copy
    if (Wordpress.isOutcomeUnknown(error)) {
      await Member.syncWithWordpress(user._id).catch(syncError => {
        console.debug('Unable to resync member after a failed update', syncError)
      })
    }

    throw error
  }

  await Onboarding.updateMemberOnboarding(user._id, storedOnboardingAt)

  Object.assign(previous, {onboardingAt: previousOnboardingAt})
  Object.assign(current, {onboardingAt: storedOnboardingAt})

  return true
}

/**
 * Flag the onboarding of a member as carried out, or not.
 * Fills `previous` and `current` for the audit trail of the caller.
 *
 * @param {Object} context
 * @param {boolean} context.onboardingDone the requested state
 * @param {boolean} context.wasDone the state before the request
 * @param {Date|null} context.onboardingAt the onboarding the flag applies to
 */
async function updateOnboardingDone({user, onboardingDone, wasDone, onboardingAt, previous, current}) {
  if (!onboardingAt) {
    throw createHttpError(409, 'Ce membre n\'a pas d\'onboarding')
  }

  if (onboardingDone === wasDone) {
    return
  }

  await Onboarding.updateMemberOnboardingDone(user._id, onboardingDone)

  Object.assign(previous, {onboardingDone: wasDone})
  Object.assign(current, {onboardingDone})
}

/**
 * Update a member.
 *
 * Callers send a flat member object and do not need to know where each field is
 * actually stored: this is where we split them. Some attributes live in
 * WordPress — the shop reads them live at checkout — and are written there
 * first; the rest belongs to us.
 *
 * Unknown and read-only keys are ignored, so a client can safely send back the
 * whole member object it received.
 *
 * What changed is accumulated along the way and audited once at the end: a single
 * request is a single entry in the trail, and a request that broke halfway leaves
 * none.
 */
export async function updateMember(req, res) {
  const user = req.rawUser
  const memberId = user._id
  const previous = {}
  const current = {}

  const wordpressChanges = Object.fromEntries(
    Object.keys(Wordpress.USER_OPTIONS)
      .filter(name => !isNil(req.body?.[name]))
      .map(name => [name, req.body[name]])
  )

  const profileChanges = Object.fromEntries(
    ['firstName', 'lastName']
      .filter(name => !isNil(req.body?.[name]))
      .map(name => [name, String(req.body[name])])
  )

  const hasOnboardingChange = !isNil(req.body?.onboardingAt)
  const onboardingAt = hasOnboardingChange ? Onboarding.parseOnboardingAtInput(req.body.onboardingAt) : null

  const hasOnboardingDoneChange = !isNil(req.body?.onboardingDone)
  const hasBadgeChange = !isNil(req.body?.badgeId)
  const hasAdminChange = !isNil(req.body?.isAdmin)
    && Boolean(req.body.isAdmin) !== Boolean(user.profile?.isAdmin)

  const hasChanges = Object.keys(wordpressChanges).length > 0
    || Object.keys(profileChanges).length > 0
    || hasOnboardingChange
    || hasOnboardingDoneChange
    || hasBadgeChange
    || hasAdminChange

  if (!hasChanges) {
    throw createHttpError(400, 'Aucun champ modifiable fourni')
  }

  /* Admin flag: it is a WordPress role, not a capability of ours */

  if (hasAdminChange) {
    if (!Member.isAdminRoleEditable(user)) {
      throw createHttpError(
        409,
        'Le rôle de ce compte ne peut être changé que depuis WordPress'
      )
    }

    const isAdmin = Boolean(req.body.isAdmin)
    const roles = await Wordpress.updateUserRoles(user.wpUserId, [isAdmin ? 'administrator' : 'customer'])

    await Member.updateMemberRoles(memberId, roles)

    Object.assign(previous, {isAdmin: Boolean(user.profile?.isAdmin), roles: user.wordpressRoles})
    Object.assign(current, {isAdmin: roles.includes('administrator'), roles})
  }

  /* Identity, stored in WordPress core rather than in ACF */

  if (Object.keys(profileChanges).length > 0) {
    if (!user.wpUserId) {
      throw createHttpError(409, 'Ce membre n\'a pas de compte WordPress associé')
    }

    const previousProfile = {
      firstName: user.firstName ?? '',
      lastName: user.lastName ?? ''
    }

    const profile = await Wordpress.updateUserProfile(user.wpUserId, profileChanges)

    await Member.updateMemberProfile(memberId, profile)

    Object.assign(previous, previousProfile)
    Object.assign(current, profile)
  }

  /* Onboarding date: a WordPress user meta, written there first */

  const onboardingChanged = hasOnboardingChange && await updateOnboardingDate({user, onboardingAt, previous, current})

  /* Onboarding carried out: only known on our side, and only meaningful for a member with an onboarding */

  if (hasOnboardingDoneChange) {
    await updateOnboardingDone({
      user,
      onboardingDone: Boolean(req.body.onboardingDone),
      // A new onboarding date resets the flag (see updateMemberOnboarding)
      wasDone: !onboardingChanged && Boolean(user.onboardingDone),
      onboardingAt: hasOnboardingChange ? onboardingAt : user.onboardingAt,
      previous,
      current
    })
  }

  /* Attributes stored in WordPress */

  if (Object.keys(wordpressChanges).length > 0) {
    if (!user.wpUserId) {
      throw createHttpError(409, 'Ce membre n\'a pas de compte WordPress associé')
    }

    const previousOptions = {
      ...Wordpress.formatUserOptions({}),
      ...user.wordpressOptions
    }

    let options

    try {
      options = await Wordpress.updateUserOptions(user.wpUserId, wordpressChanges)
    } catch (error) {
      // When we cannot tell whether WordPress applied the change, resync so that
      // what we display keeps matching what the shop enforces. On a refusal there
      // is nothing to resync: WordPress wrote nothing.
      if (Wordpress.isOutcomeUnknown(error)) {
        await Member.syncWithWordpress(memberId).catch(syncError => {
          console.debug('Unable to resync member after a failed update', syncError)
        })
      }

      throw error
    }

    await Member.updateWordpressOptions(memberId, options)

    Object.assign(previous, previousOptions)
    Object.assign(current, options)
  }

  /* Attributes stored on our side */

  if (hasBadgeChange) {
    const {badgeId} = req.body
    const previousBadgeId = user.badgeId

    if (badgeId !== previousBadgeId) {
      await Member.updateMemberBadge(memberId, badgeId)

      Audit.logAuditTrail(req.user, 'MEMBER_BADGE_ID_UPDATE', {
        memberId,
        previousBadgeId,
        badgeId
      })
    }
  }

  if (!isEqual(previous, current)) {
    Audit.logAuditTrail(req.user, 'MEMBER_UPDATE', {memberId, previous, current})
  }

  res.send(await Member.getMemberById(memberId))
}

export async function forceWordpressSync(req, res) {
  await Member.syncWithWordpress(req.rawUser._id)
  const member = await Member.getMemberById(req.rawUser._id)
  res.send(member)
}

export async function heartbeat(req, res) {
  const macAddresses = req.body.macAddresses.split(',')
  const {location} = req.body
  await Device.heartbeatDevicesByMacAddresses(macAddresses, location)
  res.sendStatus(200)
}

export async function getMacAddressesLegacy(req, res) {
  const assignedDevices = await Device.getAssignedDevices()
  const indexedDevices = groupBy(assignedDevices, 'member')

  const members = await mongo.db.collection('users')
    .find()
    .project({firstName: 1, lastName: 1, email: 1})
    .toArray()

  const rows = []

  for (const member of members) {
    const memberDevices = indexedDevices[member._id]

    if (memberDevices) {
      for (const device of memberDevices) {
        rows.push([
          device.macAddress.toUpperCase(),
          member.email,
          member.firstName,
          member.lastName
        ])
      }
    }
  }

  res.type('text/csv').send(rows.map(row => row.join('\t')).join('\n'))
}

export async function updatePresence(req, res) {
  if (!req.body.email) {
    throw createHttpError(400, 'Missing email')
  }

  const {date, email} = req.body
  const value = Number.parseFloat(req.body.amount)

  const userId = await Member.getUserIdByEmail(email)

  if (!userId) {
    throw createHttpError(404, 'Member not found')
  }

  const user = await Member.getUserById(userId)
  const {trialDay} = user
  const overrideValue = trialDay && trialDay === date ? 0 : value

  await Activity.updateMemberActivity(userId, date, value, overrideValue)

  // Mise à jour de la balance de tickets
  await Member.recomputeBalance(userId)

  res.sendStatus(200)
}

export async function syncUserWebhook(req, res) {
  const wpUserId = Number(req.body?.wpUserId || req.query?.wpUserId)
  if (!wpUserId) {
    throw createHttpError(400, 'Missing "wpUserId" parameter')
  }

  const user = await mongo.db.collection('users').findOne({wpUserId}, {projection: {_id: 1}})

  // Unknown here: a person who booked an onboarding has no purchase yet, so no purchase webhook
  // ever created them. Create (or match by email) from the WordPress account,
  // as long as it has an onboarding: other accounts stay out.
  const sync = user?._id
    ? Member.syncWithWordpress(user._id)
    : Member.reconcileOnboardingWithWordpressId(wpUserId)

  await sync

  res.sendStatus(200)
}

export async function getFlag(req, res) {
  const {flagId} = req.params

  const response = await getFlagResponse(flagId)
  res.send(response)
}

export async function presenceWebhook(req, res) {
  const {action} = req.body
  let flag = false
  // We want to trigger the reupload of presences for the given MAC Address
  if (action === 'mac') {
    let {mac, period} = req.body

    // Si period est null ou non défini, définir period à l'année en cours
    period = period ?? new Date().getFullYear()

    if (!isMacAddress(mac)) {
      throw createHttpError(400, 'Invalid MAC ' + mac)
    }

    if (!isValidDateOrPeriod(period)) {
      throw createHttpError(400, 'Invalid period ' + period)
    }

    flag = await createFlag('presences-mac', {mac, period}, req)
  }

  // We want to trigger the reupload of presences for the given date range
  if (action === 'daterange') {
    const {start, end} = req.body
    if (!isValidDateOrPeriod(start) || !isValidDateOrPeriod(end)) {
      throw createHttpError(400, 'Invalid date range ' + start + ' => ' + end)
    }

    flag = await createFlag('presences-daterange', {start, end}, req)
  }

  // We want to trigger the (re)upload of presences of the current day
  if (action === 'day') {
    flag = await createFlag('presences-day', {}, req)
  }

  if (flag) {
    return res.send(flag)
  }

  throw createHttpError(400, 'Unknown action ' + action)
}

export async function purchaseWebhook(req, res) {
  const {status} = req.body

  // Only delivered or refunded orders matter; the other statuses (pending, failed, cancelled…) are ignored
  if (!OrderSync.isOrderProcessed(status)) {
    return res.sendStatus(200)
  }

  const items = req.body.line_items
  const orderReference = req.body.number
  const purchaseDate = getOrderDay(req.body)

  const wpUserId = req.body.customer_id
  const userId = await Member.reconcileWithWordpressId(wpUserId)

  // The same event can reach us several times, and a refund changes an order we already delivered.
  // So we do not add tickets, subscriptions and memberships to what exists: we compare the order, as
  // WordPress describes it now, with what we hold for this order reference, and fix the difference.
  const lines = items.map(item => describeOrderLine(item))
  const prices = getUnitPrices(items)

  await OrderSync.syncOrder(userId, {orderReference, status, purchaseDate, lines, prices})
  await Member.recomputeBalance(userId)

  res.sendStatus(200)
}

/**
 * Day of the order (YYYY-MM-DD): the day it was delivered, or created when WordPress gives no delivery date.
 */
function getOrderDay(order) {
  const date = order.date_completed ?? order.date_created ?? ''
  return date.slice(0, 10)
}

/**
 * One line of the order, as the order sync reads it.
 * productType is one of: singleTicket, ticketsBook, subscription, membership.
 */
function describeOrderLine(item) {
  const line = {
    productType: item.productType,
    quantity: item.quantity,
    refundedQuantity: item.refundedQuantity ?? 0,
    nomad: item.nomad
  }

  if (item.productType === 'subscription') {
    // The customer chooses the day the subscription starts
    line.startDate = extractDateDebutAbonnement(item)
  }

  return line
}

/**
 * Price of one unit of each product type of the order (the first line of a type gives it).
 */
function getUnitPrices(items) {
  const prices = {}

  for (const item of items) {
    const priceIsKnown = prices[item.productType] !== undefined
    if (!priceIsKnown) {
      prices[item.productType] = Purchase.formatPrice(item.price)
    }
  }

  return prices
}

export function extractDateDebutAbonnement(product) {
  const tmCartEPOData = product.meta_data.find(m => m.key === '_tmcartepo_data')

  if (!tmCartEPOData) {
    return
  }

  const fieldData = tmCartEPOData.value.find(e => e.name === 'Date de début')

  if (fieldData) {
    return convertDate(fieldData.value)
  }
}

export async function getUsersStats(req, res) {
  const sort = ['presencesJours', 'presencesConso', 'createdAt'].includes(req.query.sort)
    ? req.query.sort
    : 'presencesJours'

  const sortOrder = sort === 'createdAt' ? 1 : -1
  const period = ['all-time', 'last-30-days', 'last-90-days', 'last-180-days', 'last-365-days'].includes(req.query.period)
    ? req.query.period
    : 'all-time'

  const aggregateSteps = [
  ]

  if (req.query.from || req.query.to) {
    const dateQuery = {}

    if (req.query.from) {
      dateQuery.$gte = req.query.from
    }

    if (req.query.to) {
      dateQuery.$lte = req.query.to
    }

    aggregateSteps.push({
      $match: {date: dateQuery}
    })
  }

  if (period !== 'all-time') {
    const numDays = Number.parseInt(period.split('-')[1], 10)
    aggregateSteps.push({
      $match: {date: {$gte: formatDate(sub(new Date(), {days: numDays}))}}
    })
  }

  aggregateSteps.push(
    {
      $group: {
        _id: '$member',
        presencesConso: {$sum: '$value'},
        presencesJours: {$sum: 1}
      }
    }
  )

  const aggregateResult = await mongo.db.collection('member_activity').aggregate(aggregateSteps).toArray()
  const indexedUserStats = keyBy(aggregateResult, '_id')

  // Upcoming onboardings and prospects have no activity: keep them out of usage stats
  const users = await Member.getAllMemberUsers()

  res.send(chain(users)
    .map(user => {
      const item = {
        _id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        createdAt: user.createdAt,
        wpUserId: user.wpUserId,
        email: user.email
      }

      const memberStats = indexedUserStats[user._id]

      if (memberStats) {
        item.presencesConso = memberStats.presencesConso
        item.presencesJours = memberStats.presencesJours
      } else {
        item.presencesConso = 0
        item.presencesJours = 0
      }

      return item
    })
    .sortBy(member => sortOrder * member[sort])
    .value()
  )
}

export async function getCurrentMembers(req, res) {
  const userDefinedDelay = Number.parseInt(req.query.delay, 10)

  if ('delay' in req.query && (!userDefinedDelay || userDefinedDelay < 0)) {
    return res.sendStatus(400)
  }

  const delay = userDefinedDelay || Device.LAST_SEEN_DELAY_IN_MIN
  const currentMembers = await Member.getCurrentMembers(delay)

  if (req.isAdmin) {
    return res.send(currentMembers)
  }

  const isUserAttending = req.user && currentMembers.some(m => m._id === req.user.id && m.attending)
  if (isUserAttending) {
    return res.send(currentMembers.map(m => Member.exposeMemberToOthers(m)))
  }

  const anonymousMembers = currentMembers.map(m => Member.anonymizeMember(m))
  res.send(anonymousMembers)
}

export async function getVotingMembers(req, res) {
  if (req.query.minActivity) {
    const parsedMinActivity = Number.parseFloat(req.query.minActivity, 10)

    if (Number.isNaN(parsedMinActivity) || parsedMinActivity < 10 || parsedMinActivity > 100) {
      return res.status(400).send({code: 400, message: 'minActivity doit être un entier compris entre 10 et 100'})
    }

    req.minActivity = parsedMinActivity
  }

  const minActivity = req.minActivity || 20

  const votingMembers = await Member.getVotingMembers(minActivity)
  res.send(votingMembers)
}

export function convertDate(frDate) {
  return `${frDate.slice(6, 10)}-${frDate.slice(3, 5)}-${frDate.slice(0, 2)}`
}

export async function getAllAuditEvents(req, res) {
  const {from, to} = parseFromTo(req.query.from, req.query.to)
  const events = await Audit.getAllAuditEvents(from, to)

  res.send(events)
}

export async function getMemberAuditTrail(req, res) {
  const {userId} = req.params

  if (!userId) {
    throw createHttpError(400, 'Missing userId')
  }

  const memberEvents = await Audit.getMemberAuditTrail(userId)

  res.send(memberEvents)
}

export async function getMemberCapabilities(req, res) {
  const member = await Member.computeMemberFromUser(req.rawUser, {withAbos: true, withActivity: true})
  const capabilities = Member.computeMemberCapabilitiesFromUser(member, req.rawUser)
  res.send(capabilities)
}

export async function updateMemberCapabilities(req, res) {
  const capabilities = req.body

  if (!capabilities) {
    throw createHttpError(400, 'Missing capabilities')
  }

  const user = req.rawUser
  const member = await Member.computeMemberFromUser(user, {withAbos: true, withActivity: true})
  const previousCapabilities = Member.computeMemberCapabilitiesFromUser(member, user)
  await Member.updateMemberCapabilities(user._id, capabilities)

  if (!isEqual(previousCapabilities, capabilities)) {
    Audit.logAuditTrail(req.user, 'MEMBER_CAPABILITIES_UPDATE', {
      memberId: user._id,
      previousCapabilities,
      capabilities
    })
  }

  res.send(capabilities)
}

export async function updateMemberBadge(req, res) {
  const memberId = req.rawUser._id
  const member = await Member.getMemberById(memberId)
  const previousBadgeId = member.badgeId

  const {badgeId} = req.body

  await Member.updateMemberBadge(memberId, badgeId)

  if (badgeId !== previousBadgeId) {
    Audit.logAuditTrail(req.user, 'MEMBER_BADGE_ID_UPDATE', {
      memberId,
      previousBadgeId,
      badgeId
    })
  }

  res.send({memberId, badgeId})
}

