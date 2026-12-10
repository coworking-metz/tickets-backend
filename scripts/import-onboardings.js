#!/usr/bin/env node
/**
 * Backfill: import the onboarding history (WordPress accounts with the `visite` meta) into the `users`
 * collection: fill `onboardingAt` for the people already in Mongo (members who ordered since their onboarding
 * included, they show as converted) and create the ones who are not there yet and never ordered.
 *
 * Idempotent. Dry run by default (writes nothing), `--apply` to write.
 *
 *   npm run onboarding:import              # dry run
 *   npm run onboarding:import -- --apply   # write
 */
/* eslint-disable no-await-in-loop -- sequential on purpose: do not overload WordPress */
import 'dotenv/config.js'

import process from 'node:process'

import * as Member from '../lib/models/member.js'
import * as Purchase from '../lib/models/purchase.js'
import * as Onboarding from '../lib/models/onboarding.js'
import mongo from '../lib/util/mongo.js'
import {getUsers} from '../lib/util/wordpress.js'

const apply = process.argv.includes('--apply')

// Only these WordPress roles can be onboardings: skip the team, technical accounts and "external".
const ONBOARDING_ROLES = new Set(['subscriber', 'customer', 'bookmify-customer'])

await mongo.connect()

const stats = {
  wordpress: 0,
  withOnboarding: 0,
  skippedRole: 0,
  skippedUnknownBuyers: 0,
  known: 0,
  matchedByEmail: 0,
  created: 0,
  failed: 0,
  upcoming: 0,
  converted: 0,
  notConverted: 0
}
const today = Onboarding.todayInParis()

try {
  console.log(apply ? 'Write mode (--apply).' : 'Dry run: nothing will be written (add --apply).')

  const wpUsers = await getUsers()
  stats.wordpress = wpUsers.length

  const onboardings = wpUsers.filter(wpUser => wpUser.onboardingAt)
  stats.withOnboarding = onboardings.length

  const withPurchases = await Purchase.getMemberIdsWithPurchases()

  for (const wpUser of onboardings) {
    const wpUserId = wpUser.id

    if (!(wpUser.roles ?? []).some(role => ONBOARDING_ROLES.has(role))) {
      stats.skippedRole++
      continue
    }

    const known = await Member.getUserByWordpressId(wpUserId)
    const byEmail = known ? null : await Member.getUserByEmail(wpUser.email)

    // Members who already ordered keep their onboarding history: it shows as converted.
    // A WooCommerce buyer who is not in Mongo yet is not created here (former customer, events…):
    // the purchase webhook creates them when they buy something we track.
    if (!known && !byEmail && Number(wpUser.orderCount) > 0) {
      stats.skippedUnknownBuyers++
      continue
    }

    if (known) {
      stats.known++
    } else if (byEmail) {
      stats.matchedByEmail++
    } else {
      stats.created++
    }

    // Where the onboarding stands, with the purchases we hold in Mongo (a new account has none)
    const mongoUser = known ?? byEmail
    const hasPurchases = Boolean(mongoUser) && withPurchases.has(mongoUser._id)

    if (Onboarding.parisDay(wpUser.onboardingAt) >= today) {
      stats.upcoming++
    } else if (hasPurchases) {
      stats.converted++
    } else {
      stats.notConverted++
    }

    if (!apply) {
      continue
    }

    try {
      await (known
        ? Member.syncWithWordpress(known._id)
        : Member.reconcileWithWordpressId(wpUserId))
    } catch (error) {
      stats.failed++
      console.error(`WP ${wpUserId} : ${error.message}`)
    }
  }
} finally {
  await mongo.disconnect()
}

console.table(stats)
