import {addDays, formatISO, isValid, parseISO, startOfMinute} from 'date-fns'
import {formatInTimeZone, zonedTimeToUtc} from 'date-fns-tz'
import createHttpError from 'http-errors'
import {ErrorCode} from '../util/errors.js'

import {PARIS_TIMEZONE} from '../dates.js'
import mongo from '../util/mongo.js'
import {parseWordpressDateTime} from '../util/wordpress.js'
import * as Purchase from './purchase.js'

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/

/**
 * Calendar day (YYYY-MM-DD) of an instant, in Paris, where onboardings are booked.
 *
 * @param {Date} date
 * @returns {string}
 */
export function parisDay(date) {
  return formatInTimeZone(date, PARIS_TIMEZONE, 'yyyy-MM-dd')
}

export function todayInParis(now = new Date()) {
  return parisDay(now)
}

/**
 * Read the onboarding date sent by a client: an ISO 8601 instant ("2026-12-15T09:00:00.000Z",
 * with Z or an offset) or a Paris wall-clock time ("2026-12-15 10:00").
 *
 * @param {unknown} value an empty value removes the onboarding
 * @returns {Date|null} null when the onboarding is removed
 * @throws {Error} 400 when the value is not a valid date
 */
export function parseOnboardingAtInput(value) {
  const text = String(value ?? '').trim()

  if (text === '') {
    return null
  }

  const onboardingAt = ISO_WITH_OFFSET.test(text) ? parseISO(text) : parseWordpressDateTime(text)

  if (!isValid(onboardingAt)) {
    throw createHttpError(400, {code: ErrorCode.INVALID_ONBOARDING_DATE_FORMAT})
  }

  return onboardingAt
}

/**
 * Whether two onboarding dates are the same appointment: onboardings are booked to the minute.
 *
 * @param {Date|null|undefined} a
 * @param {Date|null|undefined} b
 */
export function isSameOnboardingDate(a, b) {
  if (!a || !b) {
    return !a && !b
  }

  return startOfMinute(a).getTime() === startOfMinute(b).getTime()
}

/**
 * How many orders a person placed since their onboarding (the day of the onboarding included).
 * Documents bought in the same WooCommerce order count once.
 *
 * @param {Date|null|undefined} onboardingAt
 * @param {Array<{id: string, orderReference: string|undefined, day: string}>} [purchases] see getMembersPurchases
 * @returns {number|null} null when there is no onboarding
 */
export function countOrdersSinceOnboarding(onboardingAt, purchases = []) {
  if (!onboardingAt) {
    return null
  }

  const onboardingDay = parisDay(onboardingAt)
  const orders = new Set(purchases.filter(({day}) => day >= onboardingDay).map(({orderReference, id}) => orderReference ?? id))

  return orders.size
}

/**
 * People with an onboarding booked on the given day (default: today, Paris), for the on-site display.
 * Only onboardings count (someone who already purchased is a regular member and is not listed).
 * Only what the display needs: no e-mail, no activity.
 *
 * `visite` (the day) next to `onboardingAt` (the instant) is what the trombinoscope reads.
 *
 * @param {string} day YYYY-MM-DD
 * @returns {Promise<Array<{wpUserId: number, name: string, visite: string, onboardingAt: Date}>>}
 */
export async function getOnboardingsOfDay(day = todayInParis()) {
  const nextDay = formatISO(addDays(parseISO(day), 1), {representation: 'date'})

  const users = await mongo.db.collection('users')
    .find({onboardingAt: {$gte: zonedTimeToUtc(day, PARIS_TIMEZONE), $lt: zonedTimeToUtc(nextDay, PARIS_TIMEZONE)}})
    .project({wpUserId: 1, firstName: 1, lastName: 1, onboardingAt: 1})
    .sort({onboardingAt: 1})
    .toArray()

  const withPurchases = users.length > 0 ? await Purchase.getMemberIdsWithPurchases() : new Set()

  return users
    .filter(user => !withPurchases.has(user._id))
    .map(user => ({
      wpUserId: user.wpUserId,
      name: [user.firstName, user.lastName].filter(Boolean).join(' '),
      visite: day,
      onboardingAt: user.onboardingAt
    }))
}

/**
 * Mirror the onboarding date owned by WordPress, after it accepted the change.
 * A new date is a new appointment: it is not carried out yet.
 * `trialDay` is the date part of the onboarding, as exposed by the WordPress user payload.
 *
 * @param {string} memberId
 * @param {Date|null} onboardingAt null when the onboarding was removed
 */
export async function updateMemberOnboarding(memberId, onboardingAt) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {$set: {onboardingAt, trialDay: onboardingAt ? parisDay(onboardingAt) : null, onboardingDone: false}}
  )
}

/**
 * Flag an onboarding as carried out (or not). It only lives on our side: WordPress does not know it.
 *
 * @param {string} memberId
 * @param {boolean} onboardingDone
 */
export async function updateMemberOnboardingDone(memberId, onboardingDone) {
  return mongo.db.collection('users').updateOne(
    {_id: memberId},
    {$set: {onboardingDone: Boolean(onboardingDone)}}
  )
}
