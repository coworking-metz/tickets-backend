#!/usr/bin/env node
/**
 * Reconcile the orders WordPress delivered since a date with the tickets, subscriptions and memberships we
 * hold, with the exact rules of the purchase webhook (lib/models/order-sync.js):
 *  - give each "journée nomade" ticket its day and beneficiary (nomad backfill),
 *  - remove what was delivered twice,
 *  - take back what a refunded order (or a refunded quantity) delivered.
 * It never touches orders before --since (default 2024-05-01, when the webhook took over from the old
 * migration: older documents hold a whole order in one document and are left alone anyway).
 *
 * Idempotent. Dry run by default (writes nothing), `--apply` to write.
 *
 *   npm run orders:sync                          # dry run
 *   npm run orders:sync -- --nomads              # only the orders holding a "journée nomade"
 *   npm run orders:sync -- --since 2025-01-01
 *   npm run orders:sync -- --apply
 */
/* eslint-disable no-await-in-loop -- sequential on purpose: do not overload WordPress */
import 'dotenv/config.js'

import process from 'node:process'

import * as Member from '../lib/models/member.js'
import * as OrderSync from '../lib/models/order-sync.js'
import {formatPrice} from '../lib/models/purchase.js'
import mongo from '../lib/util/mongo.js'
import {getOrders} from '../lib/util/wordpress.js'

const apply = process.argv.includes('--apply')
const onlyNomads = process.argv.includes('--nomads')
const listUnknown = process.argv.includes('--list-unknown')
const sinceIndex = process.argv.indexOf('--since')
const since = sinceIndex > 0 ? process.argv[sinceIndex + 1] : '2024-05-01'

if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) {
  console.error('--since expects YYYY-MM-DD')
  process.exit(1)
}

const stats = {orders: 0, ignored: 0, unknownMember: 0, upToDate: 0, changed: 0, added: 0, removed: 0, nomadDaysSet: 0, skipped: 0, failed: 0}
const touchedMembers = new Set()

await mongo.connect()

try {
  console.log(apply ? 'Write mode (--apply).' : 'Dry run: nothing will be written (add --apply).')

  for (let year = Number(since.slice(0, 4)); year <= new Date().getFullYear(); year++) {
    const orders = await getOrders(year)

    for (const order of orders) {
      const day = order.dateCompleted ?? order.purchaseDate.slice(0, 10)

      if (!OrderSync.isOrderProcessed(order.status) || !order.orderReference || day < since) {
        stats.ignored++
        continue
      }

      const lines = order.products.filter(product => product.productType)
      if (onlyNomads && !lines.some(line => line.nomad)) {
        stats.ignored++
        continue
      }

      stats.orders++
      const member = await Member.getUserByWordpressId(order.wpUserId)

      if (!member) {
        stats.unknownMember++
        if (listUnknown) {
          console.log(`unknown buyer wp#${order.wpUserId} ${order.orderReference} ${order.status} ${day}: ${lines.map(line => `${line.productType}${line.nomad ? '(nomad)' : ''} x${line.quantity}`).join(', ')}`)
        }

        continue
      }

      const existing = await OrderSync.getExistingDocuments(order.orderReference)
      const plan = OrderSync.planOrderSync({status: order.status, lines, existing})
      stats.skipped += plan.skipped.length

      if (OrderSync.isPlanEmpty(plan)) {
        stats.upToDate++
        continue
      }

      stats.changed++
      stats.added += plan.addTickets.reduce((sum, a) => sum + a.count, 0) + plan.addSubscriptions.reduce((sum, a) => sum + a.count, 0) + plan.addMemberships.reduce((sum, a) => sum + a.count, 0)
      stats.removed += plan.remove.length
      stats.nomadDaysSet += plan.updateTicketNomads.length + plan.addTickets.reduce((sum, a) => sum + (a.nomads?.length ?? 0), 0)
      touchedMembers.add(member._id)

      const parts = [
        plan.addTickets.length + plan.addSubscriptions.length + plan.addMemberships.length > 0 && `add ${JSON.stringify([...plan.addTickets, ...plan.addSubscriptions, ...plan.addMemberships].map(a => a.count))}`,
        plan.remove.length > 0 && `remove ${plan.remove.length} (${plan.remove.map(r => r.collection).join(',')})`,
        plan.updateTicketNomads.length > 0 && `set ${plan.updateTicketNomads.length} nomad day(s)`
      ].filter(Boolean)
      console.log(`${order.orderReference} ${order.status} ${day} ${member._id}: ${parts.join(', ')}`)

      if (apply) {
        try {
          const prices = {}
          for (const line of lines) {
            prices[line.productType] ??= formatPrice(Number(line.price) / Math.max(1, Number(line.quantity)))
          }

          await OrderSync.syncOrder(member._id, {
            orderReference: order.orderReference,
            status: order.status,
            purchaseDate: day,
            lines,
            prices
          })
        } catch (error) {
          stats.failed++
          console.error(`  failed: ${error.message}`)
        }
      }
    }
  }

  if (apply) {
    for (const memberId of touchedMembers) {
      await Member.recomputeBalance(memberId)
    }
  }

  console.log(stats)
  console.log(`${touchedMembers.size} member(s) affected${apply ? ', balances recomputed' : ''}.`)
} finally {
  await mongo.disconnect()
}
