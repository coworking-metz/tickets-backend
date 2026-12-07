import {maxBy, minBy, sortBy} from 'lodash-es'
import {eachMonthOfInterval, eachWeekOfInterval, eachYearOfInterval, format, parseISO} from 'date-fns'

import {computeSubscriptionEndDate} from '../calc.js'
import * as Member from '../models/member.js'
import * as Subscription from '../models/subscription.js'
import * as Ticket from '../models/ticket.js'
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
 * Price the member paid around a date (YYYY-MM-DD): their last paid order bought until that date,
 * else their first paid order bought after, else the public price, since some members have a reduced rate.
 *
 * @param {Array<{purchased: string, price: number}>} orders sorted by purchase date
 * @param {(date: string) => number} fallback public price at a date
 */
export function priceAtDate(orders, date, fallback) {
  const paidOrders = orders.filter(({price}) => price > 0)
  const order = paidOrders.findLast(({purchased}) => purchased.slice(0, 10) <= date) ?? paidOrders[0]
  return order ? order.price : fallback(date)
}

/**
 * Cost if every presence day had been paid with tickets,
 * at the ticket price of the presence date (half day = half ticket).
 * @param {(date: string) => number} ticketPrice
 */
export function simulateAllTickets(activities, ticketPrice) {
  let amount = 0
  let tickets = 0
  for (const {date, value} of activities) {
    amount += value * ticketPrice(date)
    tickets += value
  }

  return {amount: round(amount), tickets}
}

/**
 * Cost if every presence day had been covered by subscriptions:
 * minimal coverage, each subscription starts on the first uncovered presence date.
 * @param {Array<{date: string}>} activities sorted by date
 * @param {(date: string) => number} subscriptionPrice
 */
export function simulateAllSubscriptions(activities, subscriptionPrice) {
  let amount = 0
  let subscriptions = 0
  let coveredUntil = ''
  for (const {date} of activities) {
    if (date > coveredUntil) {
      coveredUntil = computeSubscriptionEndDate(date)
      amount += subscriptionPrice(date)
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
        ...groupByPeriods('$date', {attendanceCount: {$sum: '$value'}, visitsCount: {$sum: 1}}).$facet,
        weekday: [{$group: {_id: {$subtract: [{$dayOfWeek: {$dateFromString: {dateString: '$date'}}}, 1]}, attendanceCount: {$sum: '$value'}, visitsCount: {$sum: 1}}}]
      }
    }
  ]).toArray()

  // Attendance = time on site (half day = 0.5), visits = distinct presence dates
  const index = indexById(groups)
  const count = bucket => ({attendanceCount: bucket?.attendanceCount ?? 0, visitsCount: bucket?.visitsCount ?? 0})

  return {
    from,
    to,
    attendanceCount: groups.year.reduce((sum, y) => sum + y.attendanceCount, 0),
    visitsCount: groups.year.reduce((sum, y) => sum + y.visitsCount, 0),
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
  debt: {count: 0, amount: 0},
  subscriptions: {count: 0, days: 0, amount: 0, attendanceCount: 0}
})

const addDayContribution = (contribution, {ticketsActivity, subscriptions}) => {
  const tickets = ticketsActivity?.coverage?.tickets
  if (tickets) {
    contribution.tickets.count += tickets.count
    contribution.tickets.amount += tickets.amount
    contribution.amount += tickets.amount
  }

  // Owed, not paid yet: kept out of the contribution amount
  const debt = ticketsActivity?.coverage?.debt
  if (debt) {
    contribution.debt.count += debt.value
    contribution.debt.amount += debt.amount
  }

  if (subscriptions.length > 0) {
    contribution.subscriptions.days += 1
  }

  // Time on site during subscription days, once a day even when subscriptions overlap
  if (subscriptions.length > 0) {
    contribution.subscriptions.attendanceCount += subscriptions[0].attendance
  }
}

const addSubscriptionPurchase = (contribution, {amount}) => {
  contribution.subscriptions.count += 1
  contribution.subscriptions.amount += amount
  contribution.amount += amount
}

const roundContribution = ({amount, tickets, debt, subscriptions}) => ({
  amount: round(amount),
  tickets: {count: tickets.count, amount: round(tickets.amount)},
  debt: {count: debt.count, amount: round(debt.amount)},
  subscriptions: {count: subscriptions.count, days: subscriptions.days, amount: round(subscriptions.amount), attendanceCount: subscriptions.attendanceCount}
})

/**
 * What the member contributed over the period, from their usage (see computeMemberDailyUsage()):
 * subscriptions bought in the period (or in the week, month, year) count their whole price, tickets count
 * when consumed (FIFO) since they never expire. Days without any ticket left (debt) are not counted as a contribution. Pure.
 *
 * @param {Array} dailyUsage computeMemberDailyUsage() result
 * @param {Array} purchasedSubscriptions subscriptions bought in the period
 */
export function summarizeContribution(dailyUsage, purchasedSubscriptions, from, to) {
  const total = emptyContribution()
  const buckets = Object.fromEntries(Object.keys(PERIODS).map(period => [period, new Map()]))
  const add = (date, addToContribution) => {
    addToContribution(total)
    for (const [period, key] of Object.entries(dayKeys(date))) {
      if (!buckets[period].has(key)) {
        buckets[period].set(key, emptyContribution())
      }

      addToContribution(buckets[period].get(key))
    }
  }

  for (const dayUsage of dailyUsage) {
    add(dayUsage.date, contribution => addDayContribution(contribution, dayUsage))
  }

  for (const subscription of purchasedSubscriptions) {
    add(subscription.purchased.slice(0, 10), contribution => addSubscriptionPurchase(contribution, subscription))
  }

  return {
    ...roundContribution(total),
    ...fillPeriods(from, to, (period, key) => roundContribution(buckets[period].get(key) ?? emptyContribution()))
  }
}

/**
 * What the presence days of the period cost: the tickets consumed that day, or for a subscription day
 * its amountPerAttendance (see Subscription.withUsage()), so a period cutting a subscription gets the same
 * daily cost as the subscription itself. Days in debt cost the debt the member owes. Pure.
 *
 * @param {Array} dailyUsage computeMemberDailyUsage() result, with subscriptions from Subscription.withUsage()
 */
export function computeAttendanceAmount(dailyUsage) {
  let amount = 0
  for (const {ticketsActivity, subscriptions: [subscription]} of dailyUsage) {
    if (subscription) {
      amount += subscription.attendance * (subscription.amountPerAttendance ?? 0)
    } else if (ticketsActivity?.coverage) {
      amount += (ticketsActivity.coverage.tickets?.amount ?? 0) + (ticketsActivity.coverage.debt?.amount ?? 0)
    }
  }

  return amount
}

async function getSubscriptionsActivities(memberId, subscriptions) {
  if (subscriptions.length === 0) {
    return []
  }

  return mongo.db.collection('member_activity').aggregate(activityStages(
    memberId,
    minBy(subscriptions, 'started').started,
    maxBy(subscriptions, 'ended').ended
  )).toArray()
}

async function computeMemberContribution(memberId, from, to, activities, memberSubscriptions) {
  const periodSubscriptions = memberSubscriptions.filter(({started, ended}) => started <= to && ended >= from)
  const subscriptionsActivities = await getSubscriptionsActivities(memberId, periodSubscriptions)
  const subscriptions = periodSubscriptions.map(subscription => Subscription.withUsage(subscription, subscriptionsActivities))

  // Only days paid with tickets need the activity coverage (whole history, tickets are consumed FIFO)
  let coverageByDate
  if (getTicketsActivityDates(activities, subscriptions).length > 0) {
    const coverage = await Member.computeMemberActivityCoverage(memberId)
    coverageByDate = new Map(coverage.map(activity => [activity.date, activity]))
  }

  const dailyUsage = computeMemberDailyUsage({from, to, activities, subscriptions, coverageByDate})

  return {
    contribution: summarizeContribution(
      dailyUsage,
      memberSubscriptions.filter(({purchased}) => purchased.slice(0, 10) >= from && purchased.slice(0, 10) <= to),
      from,
      to
    ),
    attendanceAmount: computeAttendanceAmount(dailyUsage)
  }
}

export async function computeMemberUsageAnalytics(memberId, {from, to}) {
  const [ticketsGroups, subscriptionsGroups, activities, memberTickets, memberSubscriptions] = await Promise.all([
    ordersByPeriods('tickets', memberId, from, to),
    ordersByPeriods('subscriptions', memberId, from, to),
    mongo.db.collection('member_activity').aggregate([
      ...activityStages(memberId, from, to),
      {$sort: {date: 1}}
    ]).toArray(),
    Ticket.getMemberTickets(memberId),
    Subscription.getMemberSubscriptions(memberId)
  ])

  const ticketOrders = sortBy(memberTickets.map(({purchased, unitAmount}) => ({purchased, price: unitAmount})), 'purchased')
  const subscriptionOrders = sortBy(memberSubscriptions.map(({purchased, amount}) => ({purchased, price: amount})), 'purchased')
  const ticketPrice = date => priceAtDate(ticketOrders, date, Ticket.ticketUnitPriceByDate)
  const subscriptionPrice = date => priceAtDate(subscriptionOrders, date, Subscription.subscriptionUnitPriceByDate)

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
  const {contribution, attendanceAmount} = await computeMemberContribution(memberId, from, to, activities, memberSubscriptions)
  const allTickets = simulateAllTickets(activities, ticketPrice)
  const attendanceCount = allTickets.tickets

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
    attendanceCount,
    contribution,
    averageContributionPerDay: attendanceCount > 0 ? round(attendanceAmount / attendanceCount) : null,
    receivedValue: allTickets.amount,
    ticketPrice: round(ticketPrice(to)),
    comparison: {
      allTickets,
      allSubscriptions: simulateAllSubscriptions(activities, subscriptionPrice)
    }
  }
}
