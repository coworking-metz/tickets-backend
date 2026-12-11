import test from 'ava'

import {buildMember} from '../models/member.js'
import {NO_NOMAD} from '../models/nomad.js'
import {countOrdersSinceOnboarding, isSameOnboardingDate, parseOnboardingAtInput, todayInParis} from '../models/onboarding.js'
import {formatWordpressDateTime, parseWordpressDateTime} from '../util/wordpress.js'

const paris = text => parseWordpressDateTime(text)

test('todayInParis: uses the Paris date, not UTC', t => {
  // 23:30 UTC on 8 December is already 9 December in Paris (UTC+1)
  t.is(todayInParis(new Date('2026-12-08T23:30:00Z')), '2026-12-09')
  t.is(todayInParis(new Date('2026-12-08T10:00:00Z')), '2026-12-08')
})

const user = extra => ({
  _id: 'u1',
  wpUserId: null, // No photo URL: PHOTOS_BASE_URL is not configured in tests
  firstName: 'Jean',
  lastName: 'Test',
  email: 'jean@example.org',
  profile: {isAdmin: false, balance: 0},
  ...extra
})

test('buildMember exposes the onboarding and whether the person ever purchased', t => {
  const onboardingAt = paris('2999-01-01 10:00:00')
  const base = {activeSubscriptions: [], memberships: [], nomad: NO_NOMAD}

  const prospect = buildMember(user({onboardingAt}), {...base, hasPurchases: false})
  t.is(prospect.onboardingAt, onboardingAt)
  t.is(prospect.hasPurchases, false)

  const member = buildMember(user({onboardingAt}), {...base, hasPurchases: true})
  t.is(member.onboardingAt, onboardingAt)
  t.is(member.hasPurchases, true)
  t.false('onboardingStatus' in member)
})

test('buildMember: hasPurchases is null without an onboarding, whatever the caller says', t => {
  const base = {activeSubscriptions: [], memberships: [], nomad: NO_NOMAD}

  for (const hasPurchases of [undefined, false, true]) {
    const member = buildMember(user(), {...base, hasPurchases})
    t.is(member.onboardingAt, null)
    t.is(member.hasPurchases, null)
  }
})

test('buildMember refuses a user with an onboarding when purchases were not computed', t => {
  const base = {activeSubscriptions: [], memberships: [], nomad: NO_NOMAD}
  const onboardingAt = paris('2999-01-01 10:00:00')

  t.throws(() => buildMember(user({onboardingAt}), base), {instanceOf: TypeError})
  t.throws(() => buildMember(user({onboardingAt}), {...base, hasPurchases: null}), {instanceOf: TypeError})
})

test('parseWordpressDateTime reads the WordPress wall-clock, with or without seconds, as a Paris instant', t => {
  t.is(parseWordpressDateTime('2026-12-15 10:00').toISOString(), '2026-12-15T09:00:00.000Z') // Winter, UTC+1
  t.is(parseWordpressDateTime('2026-12-15 10:00:00').toISOString(), '2026-12-15T09:00:00.000Z')
  t.is(parseWordpressDateTime('2026-07-15T10:00').toISOString(), '2026-07-15T08:00:00.000Z') // Summer, UTC+2
  t.is(parseWordpressDateTime('2026-03-29 03:30').toISOString(), '2026-03-29T01:30:00.000Z') // Just after the spring change
  t.is(parseWordpressDateTime('2026-10-25 01:30').toISOString(), '2026-10-24T23:30:00.000Z') // Before the autumn change
})

test('parseWordpressDateTime rejects what is not a date', t => {
  t.is(parseWordpressDateTime('15/12/2026 10:00'), null)
  t.is(parseWordpressDateTime('2026-02-30 10:00'), null)
  t.is(parseWordpressDateTime('2026-12-15 25:00'), null)
  t.is(parseWordpressDateTime(''), null)
  t.is(parseWordpressDateTime(null), null)
})

test('formatWordpressDateTime writes Paris wall-clock with seconds at 0', t => {
  t.is(formatWordpressDateTime(new Date('2026-12-15T09:00:00Z')), '2026-12-15 10:00:00')
  t.is(formatWordpressDateTime(new Date('2026-07-15T08:00:00Z')), '2026-07-15 10:00:00')
  t.is(formatWordpressDateTime(new Date('2026-12-15T23:30:00Z')), '2026-12-16 00:30:00') // Already the next day in Paris
})

test('format then parse gives the same instant', t => {
  const date = new Date('2026-06-01T07:45:00Z')
  t.is(parseWordpressDateTime(formatWordpressDateTime(date)).getTime(), date.getTime())
})

test('parseOnboardingAtInput accepts ISO instants and Paris wall-clock', t => {
  t.is(parseOnboardingAtInput('2026-12-15T09:00:00.000Z').toISOString(), '2026-12-15T09:00:00.000Z')
  t.is(parseOnboardingAtInput('2026-12-15T10:00:00+01:00').toISOString(), '2026-12-15T09:00:00.000Z')
  t.is(parseOnboardingAtInput('2026-12-15 10:00').toISOString(), '2026-12-15T09:00:00.000Z')
})

test('parseOnboardingAtInput: an empty value removes the onboarding', t => {
  t.is(parseOnboardingAtInput(''), null)
  t.is(parseOnboardingAtInput('  '), null)
  t.is(parseOnboardingAtInput(undefined), null)
})

test('parseOnboardingAtInput rejects what is not a date with a 400', t => {
  for (const value of ['demain', '15/12/2026 10:00', '2026-02-30T10:00:00Z', '2026-12-15 25:00']) {
    t.is(t.throws(() => parseOnboardingAtInput(value)).statusCode, 400, `${value}`)
  }
})

test('isSameOnboardingDate compares to the minute', t => {
  t.true(isSameOnboardingDate(new Date('2026-12-15T09:00:00Z'), new Date('2026-12-15T09:00:42Z')))
  t.false(isSameOnboardingDate(new Date('2026-12-15T09:00:00Z'), new Date('2026-12-15T09:01:00Z')))
  t.true(isSameOnboardingDate(null, undefined))
  t.false(isSameOnboardingDate(new Date('2026-12-15T09:00:00Z'), null))
})

test('buildMember exposes whether the onboarding was flagged as carried out', t => {
  const base = {activeSubscriptions: [], memberships: [], hasPurchases: false, nomad: NO_NOMAD}
  const onboardingAt = paris('2999-01-01 10:00:00')

  t.is(buildMember(user({onboardingAt}), base).onboardingDone, false)
  t.is(buildMember(user({onboardingAt, onboardingDone: true}), base).onboardingDone, true)
})

test('countOrdersSinceOnboarding counts the orders from the day of the onboarding on, once per order', t => {
  const onboardingAt = paris('2026-12-09 10:00')
  const purchases = [
    {id: 'a', orderReference: '100', day: '2026-12-08'}, // Before the onboarding
    {id: 'b', orderReference: '101', day: '2026-12-09'}, // Same day
    {id: 'c', orderReference: '101', day: '2026-12-09'}, // Same order, another document
    {id: 'd', orderReference: undefined, day: '2027-01-15'}, // Legacy document: counts on its own
    {id: 'e', orderReference: undefined, day: '2027-02-01'}
  ]

  t.is(countOrdersSinceOnboarding(onboardingAt, purchases), 3)
  t.is(countOrdersSinceOnboarding(onboardingAt, []), 0)
  t.is(countOrdersSinceOnboarding(onboardingAt), 0)
})

test('countOrdersSinceOnboarding: no onboarding, no count', t => {
  t.is(countOrdersSinceOnboarding(null, [{id: 'a', orderReference: '1', day: '2026-12-09'}]), null)
})

test('buildMember exposes the number of orders since the onboarding', t => {
  const base = {activeSubscriptions: [], memberships: [], hasPurchases: false, nomad: NO_NOMAD}
  const onboardingAt = paris('2026-12-09 10:00')

  t.is(buildMember(user({onboardingAt}), {...base, onboardingOrderCount: 2}).onboardingOrderCount, 2)
  t.is(buildMember(user({onboardingAt}), {...base, onboardingOrderCount: 0}).onboardingOrderCount, 0)
  t.is(buildMember(user(), base).onboardingOrderCount, null)
})
