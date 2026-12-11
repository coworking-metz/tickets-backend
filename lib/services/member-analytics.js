import {eachMonthOfInterval, eachWeekOfInterval, eachYearOfInterval, format, parseISO} from 'date-fns'

import {computeSubscriptionEndDate} from '../calc.js'
import * as Member from '../models/member.js'
import * as Subscription from '../models/subscription.js'
import {ticketUnitPriceByDate} from '../models/ticket.js'
import {computeMemberDailyUsage, getTicketsActivityDates} from '../stats.js'
import mongo from '../util/mongo.js'

/*
 * Member analytics over a period of dates (YYYY-MM-DD strings, bounds included).
 * Used by /api/members/:userId/analytics/* and meant to be reused by a yearly "Wrapped".
 */

const round = value => Math.round(value * 100) / 100

/*
 * Grouping periods: key expression on a YYYY-MM-DD field, and every key of [from, to] for zero-filling.
 * Weeks are ISO weeks (Monday to Sunday) keyed YYYY-Www, so a week can straddle two months or years.
 */
const PERIODS = {
  week: {
    key: field => ({$dateToString: {format: '%G-W%V', date: {$dateFromString: {dateString: field}}}}),
    each: interval => eachWeekOfInterval(interval, {weekStartsOn: 1}).map(d => format(d, 'RRRR-\'W\'II'))
  },
  month: {
    key: field => ({$substrBytes: [field, 0, 7]}),
    each: interval => eachMonthOfInterval(interval).map(d => format(d, 'yyyy-MM'))
  },
  year: {
    key: field => ({$substrBytes: [field, 0, 4]}),
    each: interval => eachYearOfInterval(interval).map(d => format(d, 'yyyy'))
  }
}

/** Every key (YYYY-Www, YYYY-MM or YYYY) of a period type within [from, to] */
export function getPeriodKeys(period, from, to) {
  return PERIODS[period].each({start: parseISO(from), end: parseISO(to)})
}

/** One $facet entry per period type, grouping on the given field */
function groupByPeriods(field, accumulators) {
  return {
    $facet: Object.fromEntries(Object.entries(PERIODS).map(([period, {key}]) =>
      [period, [{$group: {_id: key(field), ...accumulators}}]]))
  }
}

/** {byWeek, byMonth, byYear} zero-filled: build(period, key) gives the values of each bucket */
function fillPeriods(from, to, build) {
  return Object.fromEntries(Object.keys(PERIODS).map(period => [
    `by${period[0].toUpperCase()}${period.slice(1)}`,
    getPeriodKeys(period, from, to).map(key => ({[period]: key, ...build(period, key)}))
  ]))
}

const indexById = groups => Object.fromEntries(Object.entries(groups).map(([period, list]) =>
  [period, new Map(list.map(g => [g._id, g]))]))

function activityStages(memberId, from, to) {
  return [
    {$match: {member: memberId, date: {$gte: from, $lte: to}}},
    {$project: {_id: 0, date: 1, value: {$ifNull: ['$overrideValue', '$value']}}},
    {$match: {value: {$gt: 0}}}
  ]
}

async function ordersByPeriods(collection, memberId, from, to) {
  const [groups] = await mongo.db.collection(collection).aggregate([
    {$match: {memberId, purchaseDate: {$gte: from, $lte: to}}},
    groupByPeriods('$purchaseDate', {
      amount: {$sum: {$convert: {input: '$price', to: 'double', onError: 0, onNull: 0}}},
      count: {$sum: 1},
      // Items bought: a tickets order holds several tickets, a subscription order a single subscription
      quantity: {$sum: {$ifNull: ['$ticketsQuantity', 1]}}
    })
  ]).toArray()
  return groups
}

/**
 * Cost if every presence day had been paid with tickets,
 * at the ticket price of the presence date (half day = half ticket).
 */
export function simulateAllTickets(activities) {
  let amount = 0
  let tickets = 0
  for (const {date, value} of activities) {
    amount += value * ticketUnitPriceByDate(date)
    tickets += value
  }

  return {amount: round(amount), tickets}
}

/**
 * Cost if every presence day had been covered by subscriptions:
 * minimal coverage, each subscription starts on the first uncovered presence date.
 * @param {Array<{date: string}>} activities sorted by date
 */
export function simulateAllSubscriptions(activities) {
  let amount = 0
  let subscriptions = 0
  let coveredUntil = ''
  for (const {date} of activities) {
    if (date > coveredUntil) {
      coveredUntil = computeSubscriptionEndDate(date)
      amount += Subscription.subscriptionUnitPriceByDate(date)
      subscriptions++
    }
  }

  return {amount: round(amount), subscriptions}
}

export async function computeMemberAttendanceAnalytics(memberId, {from, to}) {
  const [groups] = await mongo.db.collection('member_activity').aggregate([
    ...activityStages(memberId, from, to),
    {
      $facet: {
        ...groupByPeriods('$date', {days: {$sum: '$value'}, visits: {$sum: 1}}).$facet,
        weekday: [{$group: {_id: {$subtract: [{$dayOfWeek: {$dateFromString: {dateString: '$date'}}}, 1]}, days: {$sum: '$value'}, visits: {$sum: 1}}}]
      }
    }
  ]).toArray()

  // Days = time on site (half day = 0.5), visits = distinct presence dates
  const index = indexById(groups)
  const count = bucket => ({days: bucket?.days ?? 0, visits: bucket?.visits ?? 0})

  return {
    from,
    to,
    days: groups.year.reduce((sum, y) => sum + y.days, 0),
    visits: groups.year.reduce((sum, y) => sum + y.visits, 0),
    ...fillPeriods(from, to, (period, key) => count(index[period].get(key))),
    // Weekdays like Date#getDay(): 0 = Sunday ... 6 = Saturday
    byWeekday: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({weekday, ...count(index.weekday.get(weekday))}))
  }
}

/** Period keys of a day (YYYY-MM-DD), matching the MongoDB grouping of PERIODS */
const dayKeys = date => ({
  week: format(parseISO(date), 'RRRR-\'W\'II'),
  month: date.slice(0, 7),
  year: date.slice(0, 4)
})

const emptyContribution = () => ({
  amount: 0,
  tickets: {count: 0, amount: 0},
  subscriptions: {days: 0, amount: 0, attended: 0}
})

const addDayContribution = (contribution, {ticketsActivity, subscriptions}) => {
  const tickets = ticketsActivity?.coverage?.tickets
  if (tickets) {
    contribution.tickets.count += tickets.count
    contribution.tickets.amount += tickets.amount
    contribution.amount += tickets.amount
  }

  for (const subscription of subscriptions) {
    contribution.subscriptions.days += 1
    contribution.subscriptions.amount += subscription.dailyAmount
    contribution.amount += subscription.dailyAmount
  }

  // Time on site during subscription days, once a day even when subscriptions overlap
  if (subscriptions.length > 0) {
    contribution.subscriptions.attended += subscriptions[0].attendingDuration
  }
}

const roundContribution = ({amount, tickets, subscriptions}) => ({
  amount: round(amount),
  tickets: {count: tickets.count, amount: round(tickets.amount)},
  subscriptions: {days: subscriptions.days, amount: round(subscriptions.amount), attended: subscriptions.attended}
})

/**
 * What the member contributed over the period, from their usage (see computeMemberDailyUsage()):
 * each subscription day is worth the subscription daily price (even when absent, so a subscription
 * straddling the period only counts its days inside it), each day paid with tickets is worth the tickets
 * consumed that day (FIFO). Days without any ticket left (debt) are not counted as a contribution. Pure.
 *
 * @param {Array} dailyUsage computeMemberDailyUsage() result
 */
export function summarizeContribution(dailyUsage, from, to) {
  const total = emptyContribution()
  const buckets = Object.fromEntries(Object.keys(PERIODS).map(period => [period, new Map()]))

  for (const dayUsage of dailyUsage) {
    addDayContribution(total, dayUsage)
    for (const [period, key] of Object.entries(dayKeys(dayUsage.date))) {
      if (!buckets[period].has(key)) {
        buckets[period].set(key, emptyContribution())
      }

      addDayContribution(buckets[period].get(key), dayUsage)
    }
  }

  return {
    ...roundContribution(total),
    ...fillPeriods(from, to, (period, key) => roundContribution(buckets[period].get(key) ?? emptyContribution()))
  }
}

async function computeMemberContribution(memberId, from, to, activities) {
  const memberSubscriptions = await Subscription.getMemberSubscriptions(memberId)
  const subscriptions = memberSubscriptions.filter(({started, ended}) => started <= to && ended >= from)

  // Only days paid with tickets need the activity coverage (whole history, tickets are consumed FIFO)
  let coverageByDate
  if (getTicketsActivityDates(activities, subscriptions).length > 0) {
    const coverage = await Member.computeMemberActivityCoverage(memberId)
    coverageByDate = new Map(coverage.map(activity => [activity.date, activity]))
  }

  return summarizeContribution(
    computeMemberDailyUsage({from, to, activities, subscriptions, coverageByDate}),
    from,
    to
  )
}

export async function computeMemberUsageAnalytics(memberId, {from, to}) {
  const [ticketsGroups, subscriptionsGroups, activities] = await Promise.all([
    ordersByPeriods('tickets', memberId, from, to),
    ordersByPeriods('subscriptions', memberId, from, to),
    mongo.db.collection('member_activity').aggregate([
      ...activityStages(memberId, from, to),
      {$sort: {date: 1}}
    ]).toArray()
  ])

  const ticketsIndex = indexById(ticketsGroups)
  const subscriptionsIndex = indexById(subscriptionsGroups)
  const sumOrders = groups => ({
    amount: round(groups.reduce((sum, g) => sum + (g?.amount ?? 0), 0)),
    count: groups.reduce((sum, g) => sum + (g?.count ?? 0), 0),
    quantity: groups.reduce((sum, g) => sum + (g?.quantity ?? 0), 0)
  })

  const tickets = sumOrders(ticketsGroups.year)
  const subscriptions = sumOrders(subscriptionsGroups.year)
  const orders = sumOrders([tickets, subscriptions])
  const contribution = await computeMemberContribution(memberId, from, to, activities)
  const allTickets = simulateAllTickets(activities)
  const days = allTickets.tickets

  return {
    from,
    to,
    orders: {
      ...orders,
      tickets,
      subscriptions,
      ...fillPeriods(from, to, (period, key) => {
        const periodTickets = sumOrders([ticketsIndex[period].get(key)])
        const periodSubscriptions = sumOrders([subscriptionsIndex[period].get(key)])
        return {
          ...sumOrders([periodTickets, periodSubscriptions]),
          tickets: periodTickets,
          subscriptions: periodSubscriptions
        }
      })
    },
    days,
    contribution,
    averageContributionPerDay: days > 0 ? round(contribution.amount / days) : null,
    receivedValue: allTickets.amount,
    comparison: {
      allTickets,
      allSubscriptions: simulateAllSubscriptions(activities)
    }
  }
}
