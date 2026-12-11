/**
 * "Nomades": people who bought only "journée nomade" tickets (one ticket = one day, with its date and
 * possibly a beneficiary who is not the buyer). WordPress decides what a nomad ticket is and sends it as
 * `nomad: {date, beneficiary}` on the ticket; nothing here knows a product id.
 *
 * A person is nomad as long as every purchase is a nomad ticket: buying a subscription, a membership or a
 * regular ticket makes them a regular member again, nothing to unmark.
 *
 * A nomad ticket is consumed on its day, without waiting for a presence: the balance we expose is the stored
 * one minus the nomad days already come (see computeNomadConsumption).
 */
import {formatInTimeZone} from 'date-fns-tz'
import {PARIS_TIMEZONE} from '../dates.js'
import mongo from '../util/mongo.js'

export function todayInParis(now = new Date()) {
  return formatInTimeZone(now, PARIS_TIMEZONE, 'yyyy-MM-dd')
}

/**
 * @typedef {Object} NomadDay
 * @property {string} date YYYY-MM-DD
 * @property {string|null} beneficiary name of the person who comes when it is not the buyer
 * @property {string} orderReference
 *
 * @typedef {Object} NomadSummary
 * @property {boolean} isNomad bought nomad tickets and nothing else
 * @property {NomadDay[]} days every nomad day, oldest first
 * @property {number} consumed days already come, not covered by a presence: to take off the stored balance
 */

/**
 * Nomad information of the members who bought nomad tickets (everyone else has no entry).
 * A constant number of queries whatever the number of members.
 *
 * @param {Object} [options]
 * @param {string[]} [options.memberIds] restrict to these members
 * @param {string} [options.today] YYYY-MM-DD, Paris
 * @param {boolean} [options.includeToday] count today as consumed (default). Without it only past days are:
 * for the people arriving today with a ticket for today.
 * @returns {Promise<Map<string, NomadSummary>>}
 */
export async function getNomadSummaries({memberIds, today = todayInParis(), includeToday = true} = {}) {
  const memberFilter = memberIds ? {memberId: {$in: memberIds}} : {}

  const nomadTickets = await mongo.db.collection('tickets')
    .find({...memberFilter, 'nomad.date': {$exists: true}})
    .project({memberId: 1, nomad: 1, orderReference: 1})
    .toArray()

  const summaries = new Map()
  if (nomadTickets.length === 0) {
    return summaries
  }

  const ids = [...new Set(nomadTickets.map(t => t.memberId))]

  // Anything else they bought makes them regular members
  const [otherTickets, subscriptions, memberships, activities, subscriptionList] = await Promise.all([
    mongo.db.collection('tickets').distinct('memberId', {memberId: {$in: ids}, 'nomad.date': {$exists: false}}),
    mongo.db.collection('subscriptions').distinct('memberId', {memberId: {$in: ids}}),
    mongo.db.collection('memberships').distinct('memberId', {memberId: {$in: ids}}),
    mongo.db.collection('member_activity').find({member: {$in: ids}}).project({member: 1, date: 1}).toArray(),
    mongo.db.collection('subscriptions').find({memberId: {$in: ids}}).project({memberId: 1, startDate: 1, endDate: 1}).toArray()
  ])
  const regular = new Set([...otherTickets, ...subscriptions, ...memberships])

  const activityByMember = new Map()
  for (const {member, date} of activities) {
    const dates = activityByMember.get(member) ?? []
    dates.push(date)
    activityByMember.set(member, dates)
  }

  const subscriptionsByMember = new Map()
  for (const subscription of subscriptionList) {
    const periods = subscriptionsByMember.get(subscription.memberId) ?? []
    periods.push(subscription)
    subscriptionsByMember.set(subscription.memberId, periods)
  }

  for (const ticket of nomadTickets) {
    const summary = summaries.get(ticket.memberId) ?? {isNomad: !regular.has(ticket.memberId), days: [], consumed: 0}
    summary.days.push({date: ticket.nomad.date, beneficiary: ticket.nomad.beneficiary ?? null, orderReference: ticket.orderReference})
    summaries.set(ticket.memberId, summary)
  }

  for (const [memberId, summary] of summaries) {
    summary.consumed = computeNomadConsumption({
      nomadDates: summary.days.map(day => day.date),
      activityDates: activityByMember.get(memberId) ?? [],
      subscriptions: subscriptionsByMember.get(memberId) ?? [],
      today,
      includeToday
    })
  }

  for (const summary of summaries.values()) {
    summary.days.sort((a, b) => a.date.localeCompare(b.date))
  }

  return summaries
}

/**
 * How many nomad tickets a member already used by coming on their day, beyond what the stored balance knows.
 *
 * The stored balance already counts every presence as a ticket used. So:
 *  - a nomad day with a presence is already counted (once, not twice);
 *  - a nomad day without presence is a ticket used... unless the person came on another day (not a nomad day,
 *    not covered by a subscription): that presence used the ticket of the day they did not come.
 *
 * @param {Object} input
 * @param {string[]} input.nomadDates days of the nomad tickets (one entry per ticket)
 * @param {string[]} input.activityDates days with a presence
 * @param {Array<{startDate: string, endDate: string}>} input.subscriptions
 * @param {string} input.today YYYY-MM-DD
 * @param {boolean} input.includeToday
 * @returns {number}
 */
export function computeNomadConsumption({nomadDates, activityDates, subscriptions, today, includeToday}) {
  const isDone = date => (includeToday ? date <= today : date < today)
  const nomadDays = new Set(nomadDates)
  const presenceDays = new Set(activityDates)

  const unvisitedNomadDays = nomadDates.filter(date => isDone(date) && !presenceDays.has(date)).length
  const otherPresences = [...presenceDays].filter(date =>
    isDone(date)
    && !nomadDays.has(date)
    && !subscriptions.some(s => s.startDate <= date && date <= s.endDate)
  ).length

  return Math.max(0, unvisitedNomadDays - otherPresences)
}

/** What a member without any nomad ticket looks like. */
export const NO_NOMAD = Object.freeze({isNomad: false, days: Object.freeze([]), consumed: 0})

/**
 * Balance as exposed: the stored balance (tickets bought minus tickets used by a presence) minus the nomad
 * days already come. For the notifications sent when somebody arrives, days before today only.
 */
export async function getExposedBalance(user, {includeToday = true} = {}) {
  const summaries = await getNomadSummaries({memberIds: [user._id], includeToday})
  return user.profile.balance - (summaries.get(user._id)?.consumed ?? 0)
}

/**
 * Nomad days in a period, with who comes (the buyer, or the beneficiary when it is someone else).
 *
 * @param {string} from YYYY-MM-DD
 * @param {string} to YYYY-MM-DD
 */
export async function getNomadDays(from, to) {
  const tickets = await mongo.db.collection('tickets')
    .find({'nomad.date': {$gte: from, $lte: to}})
    .sort({'nomad.date': 1})
    .toArray()

  const memberIds = [...new Set(tickets.map(t => t.memberId))]
  const users = await mongo.db.collection('users')
    .find({_id: {$in: memberIds}})
    .project({firstName: 1, lastName: 1, wpUserId: 1, email: 1})
    .toArray()
  const usersById = new Map(users.map(u => [u._id, u]))

  return tickets.map(t => {
    const user = usersById.get(t.memberId)
    return {
      date: t.nomad.date,
      memberId: t.memberId,
      wpUserId: user?.wpUserId ?? null,
      firstName: user?.firstName ?? null,
      lastName: user?.lastName ?? null,
      beneficiary: t.nomad.beneficiary ?? null,
      orderReference: t.orderReference
    }
  })
}

export function getNomadDaysOfDay(day = todayInParis()) {
  return getNomadDays(day, day)
}
