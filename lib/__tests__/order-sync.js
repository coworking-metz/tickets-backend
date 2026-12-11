import test from 'ava'

import {buildMember} from '../models/member.js'
import {NO_NOMAD, computeNomadConsumption} from '../models/nomad.js'
import {effectiveQuantity, isOrderProcessed, planOrderSync, withOrderLock} from '../models/order-sync.js'

const none = () => ({tickets: [], subscriptions: [], memberships: []})
const ticket = (_id, extra) => ({_id, productType: 'singleTicket', ticketsQuantity: 1, ...extra})

test('effectiveQuantity: quantity minus refunded, nothing for a refunded order', t => {
  t.is(effectiveQuantity('completed', {quantity: 3, refundedQuantity: 1}), 2)
  t.is(effectiveQuantity('completed', {quantity: 3}), 3)
  t.is(effectiveQuantity('completed', {quantity: 1, refundedQuantity: 5}), 0)
  t.is(effectiveQuantity('refunded', {quantity: 3}), 0)
})

test('isOrderProcessed: delivered and refunded orders only', t => {
  for (const status of ['completed', 'printed', 'refunded']) {
    t.true(isOrderProcessed(status))
  }

  for (const status of ['pending', 'processing', 'failed', 'cancelled', 'on-hold']) {
    t.false(isOrderProcessed(status))
  }
})

test('a new order adds what was bought', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [
      {productType: 'ticketsBook', quantity: 2},
      {productType: 'membership', quantity: 1},
      {productType: 'subscription', quantity: 1, startDate: '2026-12-01'}
    ],
    existing: none()
  })
  t.deepEqual(plan.addTickets, [{productType: 'ticketsBook', count: 2}])
  t.deepEqual(plan.addMemberships, [{count: 1}])
  t.deepEqual(plan.addSubscriptions, [{count: 1, startDate: '2026-12-01'}])
  t.deepEqual(plan.remove, [])
})

test('replaying the same event changes nothing (idempotent)', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [{productType: 'singleTicket', quantity: 2}, {productType: 'membership', quantity: 1}],
    existing: {tickets: [ticket('a'), ticket('b')], subscriptions: [], memberships: [{_id: 'm'}]}
  })
  t.deepEqual(plan, {addTickets: [], addSubscriptions: [], addMemberships: [], updateTicketNomads: [], remove: [], skipped: []})
})

test('duplicated documents are removed (3 delivered for a quantity of 1)', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [{productType: 'singleTicket', quantity: 1}],
    existing: {tickets: [ticket('a'), ticket('b'), ticket('c')], subscriptions: [], memberships: []}
  })
  t.is(plan.remove.length, 2)
  t.is(plan.addTickets.length, 0)
})

test('a refunded order takes everything back', t => {
  const plan = planOrderSync({
    status: 'refunded',
    lines: [{productType: 'singleTicket', quantity: 1}, {productType: 'subscription', quantity: 1}],
    existing: {tickets: [ticket('a')], subscriptions: [{_id: 's', startDate: '2026-01-01'}], memberships: []}
  })
  t.deepEqual(plan.remove, [{collection: 'tickets', _id: 'a'}, {collection: 'subscriptions', _id: 's'}])
  t.is(plan.addTickets.length + plan.addSubscriptions.length, 0)
})

test('a refunded quantity takes back only that many', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [{productType: 'singleTicket', quantity: 3, refundedQuantity: 1}],
    existing: {tickets: [ticket('a'), ticket('b'), ticket('c')], subscriptions: [], memberships: []}
  })
  t.is(plan.remove.length, 1)
})

test('migrated documents (a whole order in one document) are left alone', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [{productType: 'ticketsBook', quantity: 2}],
    existing: {tickets: [{_id: 'a', productType: 'ticketsBook', ticketsQuantity: 20, migratedFromUsersCollection: true}], subscriptions: [], memberships: []}
  })
  t.deepEqual(plan.skipped, [{productType: 'ticketsBook', reason: 'migrated documents'}])
  t.is(plan.remove.length + plan.addTickets.length, 0)
})

const nomadLine = (dates, extra) => ({productType: 'singleTicket', quantity: dates.length, nomad: {dates, beneficiary: null}, ...extra})

test('nomad tickets: one document per day, each with its date', t => {
  const plan = planOrderSync({status: 'completed', lines: [nomadLine(['2026-12-14', '2026-12-15'])], existing: none()})
  t.deepEqual(plan.addTickets, [{
    productType: 'singleTicket',
    count: 2,
    nomads: [{date: '2026-12-14', beneficiary: null}, {date: '2026-12-15', beneficiary: null}]
  }])
})

test('nomad tickets: a replay keeps the dated documents', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [nomadLine(['2026-12-14', '2026-12-15'])],
    existing: {tickets: [ticket('a', {nomad: {date: '2026-12-14', beneficiary: null}}), ticket('b', {nomad: {date: '2026-12-15', beneficiary: null}})], subscriptions: [], memberships: []}
  })
  t.deepEqual(plan, {addTickets: [], addSubscriptions: [], addMemberships: [], updateTicketNomads: [], remove: [], skipped: []})
})

test('nomad tickets: documents without a day take the days (backfill), duplicates go', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [nomadLine(['2026-12-14', '2026-12-15'])],
    existing: {tickets: [ticket('a'), ticket('b'), ticket('c'), ticket('d')], subscriptions: [], memberships: []}
  })
  t.deepEqual(plan.updateTicketNomads.map(u => u._id), ['a', 'b'])
  t.deepEqual(plan.remove.map(r => r._id), ['c', 'd'])
  t.is(plan.addTickets.length, 0)
})

test('nomad tickets: a refunded quantity takes back the last days', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [nomadLine(['2026-12-14', '2026-12-15', '2026-12-16'], {refundedQuantity: 1})],
    existing: {tickets: ['2026-12-14', '2026-12-15', '2026-12-16'].map((date, i) => ticket(`t${i}`, {nomad: {date, beneficiary: null}})), subscriptions: [], memberships: []}
  })
  t.deepEqual(plan.remove, [{collection: 'tickets', _id: 't2'}])
})

test('nomad and regular tickets of one order share the documents', t => {
  const plan = planOrderSync({
    status: 'completed',
    lines: [nomadLine(['2026-12-14']), {productType: 'singleTicket', quantity: 2}],
    existing: none()
  })
  t.deepEqual(plan.addTickets, [
    {productType: 'singleTicket', count: 2},
    {productType: 'singleTicket', count: 1, nomads: [{date: '2026-12-14', beneficiary: null}]}
  ])
})

test('withOrderLock: events for one order run one after the other', async t => {
  const steps = []
  const slow = withOrderLock('POUL-1', async () => {
    steps.push('start 1')
    await new Promise(resolve => {
      setTimeout(resolve, 20)
    })
    steps.push('end 1')
  })
  const fast = withOrderLock('POUL-1', async () => {
    steps.push('start 2')
  })
  await Promise.all([slow, fast])
  t.deepEqual(steps, ['start 1', 'end 1', 'start 2'])
})

const memberOf = (balance, nomad) => buildMember(
  {_id: 'u1', wpUserId: null, firstName: 'A', lastName: 'B', email: 'a@b.c', profile: {isAdmin: false, balance}},
  {activeSubscriptions: [], memberships: [], nomad}
)

test('buildMember: the balance loses the nomad days already come', t => {
  const days = [{date: '2026-12-01', beneficiary: null, orderReference: 'POUL-1'}, {date: '2999-01-01', beneficiary: null, orderReference: 'POUL-2'}]
  const member = memberOf(2, {isNomad: true, days, consumed: 1})
  t.is(member.balance, 1)
  t.true(member.isNomad)
  t.deepEqual(member.nomadDays, days)
})

test('buildMember: without nomad ticket the balance is the stored one', t => {
  const member = memberOf(4, NO_NOMAD)
  t.is(member.balance, 4)
  t.false(member.isNomad)
  t.deepEqual(member.nomadDays, [])
})

test('buildMember: refuses to guess whether somebody is nomad', t => {
  t.throws(() => memberOf(1, undefined), {instanceOf: TypeError})
})

const consumption = input => computeNomadConsumption({subscriptions: [], activityDates: [], today: '2026-12-11', includeToday: true, ...input})

test('nomad consumption: a past day without presence is used, a future day is not', t => {
  t.is(consumption({nomadDates: ['2026-12-01', '2026-12-11', '2026-12-12']}), 2)
  t.is(consumption({nomadDates: ['2026-12-01', '2026-12-11', '2026-12-12'], includeToday: false}), 1)
})

test('nomad consumption: a day with a presence is already in the stored balance, not counted twice', t => {
  t.is(consumption({nomadDates: ['2026-12-01'], activityDates: ['2026-12-01']}), 0)
})

test('nomad consumption: coming on another day used the ticket of the day not come', t => {
  t.is(consumption({nomadDates: ['2026-05-30'], activityDates: ['2026-05-29']}), 0)
  t.is(consumption({nomadDates: ['2026-05-30', '2026-05-31'], activityDates: ['2026-05-29']}), 1)
})

test('nomad consumption: a presence covered by a subscription used no ticket', t => {
  const subscriptions = [{startDate: '2026-11-01', endDate: '2026-11-30'}]
  t.is(consumption({nomadDates: ['2026-12-01'], activityDates: ['2026-11-15'], subscriptions}), 1)
})
