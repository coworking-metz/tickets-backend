/**
 * Reconcile a WooCommerce order with the tickets, subscriptions and memberships we hold for it.
 *
 * WordPress tells us what the order is *now* (status, quantity of each line, quantity refunded). We compare
 * it with what exists for that order reference and add or remove documents until both agree. Replaying the
 * same event changes nothing: that is what makes the webhook safe to receive twice, and lets a refund
 * take back what a delivery gave.
 *
 * planOrderSync() is pure (no database), the executor is applyOrderSyncPlan().
 */
import mongo from '../util/mongo.js'
import * as Ticket from './ticket.js'
import * as Subscription from './subscription.js'
import * as Membership from './membership.js'

// Statuses that deliver the order. Anything else is ignored (pending, failed, cancelled…).
export const DELIVERED_STATUSES = new Set(['completed', 'printed'])
export const REFUNDED_STATUS = 'refunded'

/**
 * How many tickets one unit of a ticket product gives (one "ticket" document is created per ticket).
 */
function ticketsInOneUnit(productType) {
  if (productType === 'singleTicket') {
    // A single ticket is one ticket (the "journée nomade" product is a single ticket too)
    return 1
  }

  if (productType === 'ticketsBook') {
    // A book holds ten tickets
    return 10
  }

  throw new Error('Not a ticket product: ' + productType)
}

/**
 * Total quantity we must hold for these lines, refunds taken out.
 */
function expectedQuantity(lines, status) {
  let total = 0
  for (const line of lines) {
    total += effectiveQuantity(status, line)
  }

  return total
}

/**
 * How many units of the line we must hold: its quantity minus what was refunded, nothing for a refunded order.
 * A refund entered as an amount (no quantity) takes nothing back: it is a commercial gesture.
 */
export function effectiveQuantity(status, line) {
  if (status === REFUNDED_STATUS) {
    return 0
  }

  return Math.max(0, (Number(line.quantity) || 0) - (Number(line.refundedQuantity) || 0))
}

export function isOrderProcessed(status) {
  return DELIVERED_STATUSES.has(status) || status === REFUNDED_STATUS
}

/**
 * @typedef {Object} OrderLine
 * @property {string} productType singleTicket, ticketsBook, subscription or membership
 * @property {number} quantity
 * @property {number} [refundedQuantity]
 * @property {string} [startDate] first day of a subscription (YYYY-MM-DD)
 * @property {{dates: string[], beneficiary: string|null}} [nomad] present for a "journée nomade" line
 *
 * @typedef {Object} ExistingDocuments the documents already held for the order reference
 * @property {Object[]} tickets
 * @property {Object[]} subscriptions
 * @property {Object[]} memberships
 */

/**
 * What to do so that the documents match the order.
 *
 * @param {Object} input
 * @param {string} input.status order status
 * @param {OrderLine[]} input.lines
 * @param {ExistingDocuments} input.existing
 * @returns {{
 *   addTickets: Array<{productType: string, count: number, nomads?: Array<{date: string, beneficiary: string|null}>}>,
 *   addSubscriptions: Array<{count: number, startDate: string}>,
 *   addMemberships: Array<{count: number}>,
 *   updateTicketNomads: Array<{_id: string, nomad: {date: string, beneficiary: string|null}}>,
 *   remove: Array<{collection: string, _id: string}>,
 *   skipped: Array<{productType: string, reason: string}>
 * }}
 */
export function planOrderSync({status, lines, existing}) {
  const plan = {addTickets: [], addSubscriptions: [], addMemberships: [], updateTicketNomads: [], remove: [], skipped: []}

  // An order can hold several lines of the same product type: we plan each product type as a whole.
  // A product type with no line in the order is left alone (nothing is added, nothing is removed).
  const singleTicketLines = lines.filter(line => line.productType === 'singleTicket')
  const ticketsBookLines = lines.filter(line => line.productType === 'ticketsBook')
  const subscriptionLines = lines.filter(line => line.productType === 'subscription')
  const membershipLines = lines.filter(line => line.productType === 'membership')

  if (singleTicketLines.length > 0) {
    const existingSingleTickets = existing.tickets.filter(ticket => ticket.productType === 'singleTicket')
    planTickets(plan, {productType: 'singleTicket', lines: singleTicketLines, existing: existingSingleTickets, status})
  }

  if (ticketsBookLines.length > 0) {
    const existingTicketsBooks = existing.tickets.filter(ticket => ticket.productType === 'ticketsBook')
    planTickets(plan, {productType: 'ticketsBook', lines: ticketsBookLines, existing: existingTicketsBooks, status})
  }

  if (subscriptionLines.length > 0) {
    planSubscriptions(plan, {lines: subscriptionLines, existing: existing.subscriptions, status})
  }

  if (membershipLines.length > 0) {
    planMemberships(plan, {lines: membershipLines, existing: existing.memberships, status})
  }

  return plan
}

/** One document per day: the first `effective` days of each line stay, the last ones are taken back by a refund. */
function nomadDocuments(lines, status) {
  const nomads = []
  for (const line of lines) {
    const effective = effectiveQuantity(status, line)
    for (const date of (line.nomad.dates ?? []).slice(0, effective)) {
      nomads.push({date, beneficiary: line.nomad.beneficiary ?? null})
    }
  }

  return nomads
}

/**
 * Tickets of one product type. "Journée nomade" lines are tickets too, but each document carries its day.
 * Documents already holding an expected day stay; undated documents (bought before we stored the day) are
 * shared between the regular lines and the missing days; the rest is a duplicate or a refunded day.
 */
function planTickets(plan, {productType, lines, existing, status}) {
  // Documents migrated from the old users collection hold a whole order in one document: leave them alone
  if (existing.some(t => t.migratedFromUsersCollection)) {
    plan.skipped.push({productType, reason: 'migrated documents'})
    return
  }

  const expectedNomads = nomadDocuments(lines.filter(line => line.nomad), status)
  const regularLines = lines.filter(line => !line.nomad)
  const expectedRegular = expectedQuantity(regularLines, status)

  const kept = new Set()
  const missingNomads = []

  for (const nomad of expectedNomads) {
    const match = existing.find(t => !kept.has(t._id) && t.nomad?.date === nomad.date)
    if (match) {
      kept.add(match._id)
      if ((match.nomad.beneficiary ?? null) !== nomad.beneficiary) {
        plan.updateTicketNomads.push({_id: match._id, nomad})
      }
    } else {
      missingNomads.push(nomad)
    }
  }

  const pool = existing.filter(t => !kept.has(t._id) && !t.nomad?.date)

  // Regular tickets first, then the days still missing
  const regularKept = pool.splice(0, expectedRegular)
  for (const doc of regularKept) {
    kept.add(doc._id)
  }

  if (regularKept.length < expectedRegular) {
    plan.addTickets.push({productType, count: expectedRegular - regularKept.length})
  }

  const toCreate = []
  for (const nomad of missingNomads) {
    const doc = pool.shift()
    if (doc) {
      kept.add(doc._id)
      plan.updateTicketNomads.push({_id: doc._id, nomad})
    } else {
      toCreate.push(nomad)
    }
  }

  if (toCreate.length > 0) {
    plan.addTickets.push({productType, count: toCreate.length, nomads: toCreate})
  }

  for (const doc of existing) {
    if (!kept.has(doc._id)) {
      plan.remove.push({collection: 'tickets', _id: doc._id})
    }
  }
}

/**
 * Subscriptions: we must hold as many as the order says. Missing ones are added (starting on the date
 * the customer chose), extra ones are removed, the most recent first.
 */
function planSubscriptions(plan, {lines, existing, status}) {
  const missing = expectedQuantity(lines, status) - existing.length

  if (missing > 0) {
    const lineWithStartDate = lines.find(line => line.startDate)
    plan.addSubscriptions.push({count: missing, startDate: lineWithStartDate?.startDate})
  }

  if (missing < 0) {
    removeNewest(plan, {collection: 'subscriptions', existing, count: -missing, dateField: 'startDate'})
  }
}

/**
 * Memberships: same as subscriptions, a membership starts on the day of the purchase.
 */
function planMemberships(plan, {lines, existing, status}) {
  const missing = expectedQuantity(lines, status) - existing.length

  if (missing > 0) {
    plan.addMemberships.push({count: missing})
  }

  if (missing < 0) {
    removeNewest(plan, {collection: 'memberships', existing, count: -missing, dateField: 'membershipStart'})
  }
}

function removeNewest(plan, {collection, existing, count, dateField}) {
  const newestFirst = [...existing].sort((a, b) => String(b[dateField] ?? '').localeCompare(String(a[dateField] ?? '')))
  for (const doc of newestFirst.slice(0, count)) {
    plan.remove.push({collection, _id: doc._id})
  }
}

export function isPlanEmpty(plan) {
  return plan.addTickets.length === 0
    && plan.addSubscriptions.length === 0
    && plan.addMemberships.length === 0
    && plan.updateTicketNomads.length === 0
    && plan.remove.length === 0
}

/** The documents we hold for an order reference. */
export async function getExistingDocuments(orderReference) {
  const [tickets, subscriptions, memberships] = await Promise.all(
    ['tickets', 'subscriptions', 'memberships'].map(name => mongo.db.collection(name).find({orderReference}).toArray())
  )
  return {tickets, subscriptions, memberships}
}

/**
 * Execute a plan with the regular add/remove functions (they also keep the deprecated users fields in line).
 *
 * @param {string} memberId
 * @param {Object} plan from planOrderSync()
 * @param {Object} order
 * @param {string} order.orderReference
 * @param {string} order.purchaseDate YYYY-MM-DD
 * @param {Object} prices price of one unit per product type
 */
export async function applyOrderSyncPlan(memberId, plan, {orderReference, purchaseDate, prices}) {
  const purchaseOf = productType => ({purchaseDate, orderReference, productType, price: prices[productType]})

  // Sequential on purpose: the order of the writes follows the plan
  /* eslint-disable no-await-in-loop */
  for (const {collection, _id} of plan.remove) {
    if (collection === 'tickets') {
      await Ticket.removeTicket(_id)
    }

    if (collection === 'subscriptions') {
      await Subscription.removeSubscription(_id)
    }

    if (collection === 'memberships') {
      await Membership.removeMembership(_id)
    }
  }

  for (const {_id, nomad} of plan.updateTicketNomads) {
    await Ticket.setTicketNomad(_id, nomad)
  }

  for (const add of plan.addTickets) {
    const ticketsPerUnit = ticketsInOneUnit(add.productType)
    const purchase = {...purchaseOf(add.productType), nomads: add.nomads}
    await Ticket.addTicketsToMember(memberId, ticketsPerUnit, purchase, add.count)
  }

  for (const add of plan.addSubscriptions) {
    await Subscription.addSubscriptionsToMember(memberId, add.startDate || purchaseDate, purchaseOf('subscription'), add.count)
  }

  for (const add of plan.addMemberships) {
    await Membership.addMembershipToMember(memberId, purchaseDate, purchaseOf('membership'), add.count)
  }
  /* eslint-enable no-await-in-loop */
}

/**
 * Reconcile the documents of an order with what WordPress says it is now. Idempotent.
 *
 * @returns {Promise<Object>} the plan that was applied (empty when nothing changed)
 */
export function syncOrder(memberId, {orderReference, status, purchaseDate, lines, prices}) {
  return withOrderLock(orderReference, async () => {
    const existing = await getExistingDocuments(orderReference)
    const plan = planOrderSync({status, lines, existing})

    if (!isPlanEmpty(plan)) {
      await applyOrderSyncPlan(memberId, plan, {orderReference, purchaseDate, prices})
    }

    return plan
  })
}

// One order is reconciled at a time: two events for the same order must not both see "nothing yet"
const locks = new Map()

/**
 * Run `task` after the ones already waiting for the same key.
 */
export async function withOrderLock(orderReference, task) {
  const previous = locks.get(orderReference) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(task)
  locks.set(orderReference, next)

  try {
    return await next
  } finally {
    if (locks.get(orderReference) === next) {
      locks.delete(orderReference)
    }
  }
}
