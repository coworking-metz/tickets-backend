import test from 'ava'
import {MongoMemoryServer} from 'mongodb-memory-server'

import {parsePeriod} from '../dates.js'
import mongo from '../util/mongo.js'
import {subscriptionUnitPriceByDate} from '../models/subscription.js'
import {ticketUnitPriceByDate} from '../models/ticket.js'
import {
  computeMemberAttendanceAnalytics,
  computeMemberUsageAnalytics,
  getPeriodKeys,
  priceAtDate,
  simulateAllSubscriptions,
  simulateAllTickets
} from '../services/member-analytics.js'

/* In-memory MongoDB for services tests */

let mongod

test.before(async () => {
  mongod = await MongoMemoryServer.create()
  await mongo.connect(mongod.getUri())
  await mongo.db.collection('member_activity').insertMany([
    {member: 'alice', date: '2025-01-31', value: 1}, // Friday
    {member: 'alice', date: '2025-02-03', value: 0.5}, // Monday
    {member: 'alice', date: '2025-02-10', value: 1, overrideValue: 0.5}, // Monday
    {member: 'alice', date: '2025-02-11', value: 1, overrideValue: 0}, // Ignored
    {member: 'alice', date: '2025-04-01', value: 1}, // Out of period
    {member: 'bob', date: '2025-02-03', value: 1}
  ])
  await mongo.db.collection('tickets').insertMany([
    {_id: 't1', memberId: 'alice', purchaseDate: '2025-01-05', ticketsQuantity: 10, price: 80, productType: 'ticketsBook'},
    {_id: 't2', memberId: 'alice', purchaseDate: '2025-02-20', ticketsQuantity: 1, price: 0, productType: 'ticketsFromManager'},
    {_id: 't3', memberId: 'alice', purchaseDate: '2024-12-20', ticketsQuantity: 10, price: 80}
  ])
  await mongo.db.collection('subscriptions').insertMany([
    {_id: 's1', memberId: 'alice', purchaseDate: '2025-01-25', startDate: '2025-01-25', endDate: '2025-02-24', price: 80}
  ])
})

test.after.always(async () => {
  await mongo.disconnect(true)
  await mongod?.stop()
})

/* Period parsing: parsePeriod() */

test('parsePeriod / defaults to January 1st of the current year until today', t => {
  const {from, to} = parsePeriod({})
  t.regex(to, /^\d{4}-\d{2}-\d{2}$/)
  t.is(from, `${to.slice(0, 4)}-01-01`)
})

test('parsePeriod / accepts a single day and long periods', t => {
  t.deepEqual(parsePeriod({from: '2025-03-01', to: '2025-03-01'}), {from: '2025-03-01', to: '2025-03-01'})
  t.deepEqual(parsePeriod({from: '2014-01-01', to: '2026-12-31'}), {from: '2014-01-01', to: '2026-12-31'})
})

test('parsePeriod / rejects invalid dates with 400', t => {
  for (const query of [
    {from: '2025-02-30'},
    {to: '2025-13-01'},
    {from: 'foo'},
    {from: ['2025-01-01', '2025-02-01']}
  ]) {
    const error = t.throws(() => parsePeriod(query))
    t.is(error.status, 400)
  }
})

test('parsePeriod / normalizes single-digit months and days', t => {
  t.deepEqual(parsePeriod({from: '2025-1-5', to: '2025-03-01'}), {from: '2025-01-05', to: '2025-03-01'})
})

test('parsePeriod / rejects from after to with 400', t => {
  const error = t.throws(() => parsePeriod({from: '2025-03-02', to: '2025-03-01'}))
  t.is(error.status, 400)
})

/* Pure helpers */

test('getPeriodKeys / lists every week, month and year of a partial period', t => {
  t.deepEqual(getPeriodKeys('week', '2024-12-28', '2025-01-06'), ['2024-W52', '2025-W01', '2025-W02'])
  t.deepEqual(getPeriodKeys('month', '2024-11-15', '2025-02-03'), ['2024-11', '2024-12', '2025-01', '2025-02'])
  t.deepEqual(getPeriodKeys('year', '2024-11-15', '2025-02-03'), ['2024', '2025'])
})

test('simulateAllTickets / no activity costs nothing', t => {
  t.deepEqual(simulateAllTickets([], ticketUnitPriceByDate), {amount: 0, tickets: 0})
})

test('simulateAllTickets / uses the ticket price at the presence date and half days', t => {
  t.deepEqual(simulateAllTickets([
    {date: '2024-04-15', value: 1}, // 6 €
    {date: '2024-06-03', value: 0.5}, // 4 €
    {date: '2024-06-04', value: 1} // 8 €
  ], ticketUnitPriceByDate), {amount: 18, tickets: 2.5})
})

test('simulateAllSubscriptions / no activity costs nothing', t => {
  t.deepEqual(simulateAllSubscriptions([], subscriptionUnitPriceByDate), {amount: 0, subscriptions: 0})
})

test('simulateAllSubscriptions / one subscription straddling two months', t => {
  t.deepEqual(simulateAllSubscriptions([
    {date: '2025-01-20', value: 1},
    {date: '2025-02-10', value: 0.5},
    {date: '2025-02-19', value: 1} // Last covered day
  ], subscriptionUnitPriceByDate), {amount: 80, subscriptions: 1})
})

test('simulateAllSubscriptions / starts a new subscription on the first uncovered day', t => {
  t.deepEqual(simulateAllSubscriptions([
    {date: '2024-04-02', value: 1}, // 60 €, until 2024-05-01
    {date: '2024-05-02', value: 1}, // 80 €
    {date: '2024-05-30', value: 1}
  ], subscriptionUnitPriceByDate), {amount: 140, subscriptions: 2})
})

test('priceAtDate / uses the last paid order until the date, else the first after, else the fallback', t => {
  const orders = [
    {purchased: '2025-01-10', price: 5},
    {purchased: '2025-02-10', price: 0}, // Free, ignored
    {purchased: '2025-03-10', price: 7}
  ]
  const fallback = () => 8
  t.is(priceAtDate(orders, '2025-02-20', fallback), 5)
  t.is(priceAtDate(orders, '2025-03-10', fallback), 7)
  t.is(priceAtDate(orders, '2024-12-01', fallback), 5)
  t.is(priceAtDate([{purchased: '2025-01-10', price: 0}], '2025-02-01', fallback), 8)
  t.is(priceAtDate([], '2025-02-01', fallback), 8)
})

/* Services */

const period = {from: '2025-01-01', to: '2025-03-31'}

const nonEmpty = buckets => buckets.filter(b => (b.visitsCount ?? b.count) > 0)

test.serial('computeMemberAttendanceAnalytics / counts days by week, month, year and weekday', async t => {
  const {byWeek, byYear, ...stats} = await computeMemberAttendanceAnalytics('alice', period)
  t.is(byWeek.length, 14)
  t.deepEqual(nonEmpty(byWeek), [
    {week: '2025-W05', attendanceCount: 1, visitsCount: 1},
    {week: '2025-W06', attendanceCount: 0.5, visitsCount: 1},
    {week: '2025-W07', attendanceCount: 0.5, visitsCount: 1}
  ])
  t.deepEqual(byYear, [{year: '2025', attendanceCount: 2, visitsCount: 3}])
  t.deepEqual(stats, {
    ...period,
    attendanceCount: 2,
    visitsCount: 3,
    byMonth: [
      {month: '2025-01', attendanceCount: 1, visitsCount: 1},
      {month: '2025-02', attendanceCount: 1, visitsCount: 2},
      {month: '2025-03', attendanceCount: 0, visitsCount: 0}
    ],
    byWeekday: [
      {weekday: 0, attendanceCount: 0, visitsCount: 0},
      {weekday: 1, attendanceCount: 1, visitsCount: 2},
      {weekday: 2, attendanceCount: 0, visitsCount: 0},
      {weekday: 3, attendanceCount: 0, visitsCount: 0},
      {weekday: 4, attendanceCount: 0, visitsCount: 0},
      {weekday: 5, attendanceCount: 1, visitsCount: 1},
      {weekday: 6, attendanceCount: 0, visitsCount: 0}
    ]
  })
})

test.serial('computeMemberAttendanceAnalytics / member without activity', async t => {
  const stats = await computeMemberAttendanceAnalytics('nobody', period)
  t.is(stats.attendanceCount, 0)
  t.is(stats.visitsCount, 0)
  t.is(stats.byMonth.length, 3)
  t.true(stats.byWeekday.every(({attendanceCount, visitsCount}) => attendanceCount === 0 && visitsCount === 0))
})

test.serial('computeMemberUsageAnalytics / orders, received value and comparison', async t => {
  const {orders: {byWeek, byYear, ...orders}, contribution, ...stats} = await computeMemberUsageAnalytics('alice', period)
  t.is(byWeek.length, 14)
  t.deepEqual(nonEmpty(byWeek).map(({week, amount, count}) => ({week, amount, count})), [
    {week: '2025-W01', amount: 80, count: 1},
    {week: '2025-W04', amount: 80, count: 1},
    {week: '2025-W08', amount: 0, count: 1}
  ])
  t.deepEqual(byYear, [{year: '2025', amount: 160, count: 3, quantity: 12, tickets: {amount: 80, count: 2, quantity: 11}, subscriptions: {amount: 80, count: 1, quantity: 1}}])
  t.deepEqual({...stats, orders}, {
    ...period,
    orders: {
      amount: 160,
      count: 3,
      quantity: 12,
      tickets: {amount: 80, count: 2, quantity: 11},
      subscriptions: {amount: 80, count: 1, quantity: 1},
      byMonth: [
        {month: '2025-01', amount: 160, count: 2, quantity: 11, tickets: {amount: 80, count: 1, quantity: 10}, subscriptions: {amount: 80, count: 1, quantity: 1}},
        {month: '2025-02', amount: 0, count: 1, quantity: 1, tickets: {amount: 0, count: 1, quantity: 1}, subscriptions: {amount: 0, count: 0, quantity: 0}},
        {month: '2025-03', amount: 0, count: 0, quantity: 0, tickets: {amount: 0, count: 0, quantity: 0}, subscriptions: {amount: 0, count: 0, quantity: 0}}
      ]
    },
    attendanceCount: 2,
    averageContributionPerDay: 40,
    receivedValue: 16,
    ticketPrice: 8,
    comparison: {
      allTickets: {amount: 16, tickets: 2},
      allSubscriptions: {amount: 80, subscriptions: 1}
    }
  })
})

test.serial('computeMemberUsageAnalytics / member without orders nor activity', async t => {
  const stats = await computeMemberUsageAnalytics('nobody', period)
  t.is(stats.orders.amount, 0)
  t.is(stats.orders.count, 0)
  t.is(stats.attendanceCount, 0)
  t.is(stats.averageContributionPerDay, null)
  t.is(stats.contribution.amount, 0)
  t.deepEqual(stats.comparison, {allTickets: {amount: 0, tickets: 0}, allSubscriptions: {amount: 0, subscriptions: 0}})
})

test.serial('computeMemberUsageAnalytics / contribution counts subscriptions bought in the period', async t => {
  // Subscription s1 bought on 2025-01-25 (80 €), covering 2025-01-25 to 2025-02-24
  const {contribution} = await computeMemberUsageAnalytics('alice', period)
  t.is(contribution.amount, 80)
  t.deepEqual(contribution.subscriptions, {count: 1, days: 31, amount: 80, attendanceCount: 2})
  t.deepEqual(contribution.byMonth.map(({month, amount}) => ({month, amount})), [
    {month: '2025-01', amount: 80},
    {month: '2025-02', amount: 0},
    {month: '2025-03', amount: 0}
  ])

  const {contribution: february} = await computeMemberUsageAnalytics('alice', {from: '2025-02-01', to: '2025-02-28'})
  t.deepEqual(february.subscriptions, {count: 0, days: 24, amount: 0, attendanceCount: 1})
})

test.serial('computeMemberUsageAnalytics / daily cost spreads a subscription over its whole presence days', async t => {
  // Subscription s1 (80 €) has 2 presence days in total: 2025-01-31 (1) and 2025-02-03 + 2025-02-10 (0.5 each)
  const {averageContributionPerDay: whole} = await computeMemberUsageAnalytics('alice', period)
  t.is(whole, 40)

  // A period cutting the subscription keeps the same daily cost
  const {averageContributionPerDay: january} = await computeMemberUsageAnalytics('alice', {from: '2025-01-01', to: '2025-01-31'})
  t.is(january, 40)
})

test.serial('computeMemberUsageAnalytics / contribution counts tickets consumed in the period', async t => {
  await mongo.db.collection('tickets').insertOne(
    {_id: 'c1', memberId: 'carol', purchaseDate: '2024-12-01', ticketsQuantity: 10, price: 60}
  )
  await mongo.db.collection('member_activity').insertMany([
    {member: 'carol', date: '2024-12-15', value: 1}, // Before the period, consumes the first ticket
    {member: 'carol', date: '2025-02-04', value: 1},
    {member: 'carol', date: '2025-02-05', value: 0.5}
  ])

  const {contribution, orders, averageContributionPerDay} = await computeMemberUsageAnalytics('carol', period)
  t.is(orders.count, 0) // Bought before the period
  t.deepEqual(contribution.tickets, {count: 1.5, amount: 9})
  t.is(contribution.amount, 9)
  t.is(averageContributionPerDay, 6)
})

test.serial('computeMemberUsageAnalytics / values tickets and subscriptions at the price the member paid', async t => {
  await mongo.db.collection('tickets').insertOne(
    {_id: 'd1', memberId: 'dave', purchaseDate: '2025-01-02', ticketsQuantity: 10, price: 50} // Reduced rate
  )
  await mongo.db.collection('subscriptions').insertOne(
    {_id: 'd2', memberId: 'dave', purchaseDate: '2024-06-01', startDate: '2024-06-01', endDate: '2024-06-30', price: 50}
  )
  await mongo.db.collection('member_activity').insertMany([
    {member: 'dave', date: '2025-02-04', value: 1},
    {member: 'dave', date: '2025-02-05', value: 0.5}
  ])

  const {receivedValue, ticketPrice, comparison} = await computeMemberUsageAnalytics('dave', period)
  t.is(receivedValue, 7.5)
  t.is(ticketPrice, 5)
  t.deepEqual(comparison.allSubscriptions, {amount: 50, subscriptions: 1})
})

test.serial('computeMemberUsageAnalytics / daily cost counts days in debt', async t => {
  await mongo.db.collection('tickets').insertOne(
    {_id: 'e1', memberId: 'erin', purchaseDate: '2025-01-02', ticketsQuantity: 1, price: 6}
  )
  await mongo.db.collection('member_activity').insertMany([
    {member: 'erin', date: '2025-02-04', value: 1}, // Last ticket, 6 €
    {member: 'erin', date: '2025-02-05', value: 1} // Debt, 8 €
  ])

  const {contribution, averageContributionPerDay} = await computeMemberUsageAnalytics('erin', period)
  t.is(contribution.amount, 6)
  t.deepEqual(contribution.debt, {count: 1, amount: 8})
  t.is(averageContributionPerDay, 7)
})
