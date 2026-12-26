#!/usr/bin/env node
import 'dotenv/config.js'

import process from 'node:process'

import cors from 'cors'
import {add} from 'date-fns'
import express from 'express'
import createHttpError from 'http-errors'
import morgan from 'morgan'

import {ErrorCode, errorHandler} from './lib/util/errors.js'
import mongo from './lib/util/mongo.js'
import {setupPassport} from './lib/util/passport.js'
import w from './lib/util/w.js'
import {validateAndParseJson} from './lib/util/woocommerce.js'

import devicesRoutes from './lib/routes/devices.js'
import onPremiseRoutes, {unlockFrontGate} from './lib/routes/on-premise.js'
import pushTokensRoutes from './lib/routes/push-tokens.js'
import statsRoutes from './lib/routes/stats.js'

import * as Member from './lib/models/member.js'

import cache from './lib/util/cache.js'

import {
  addMemberActivity,
  addMemberMembership,
  coworkersNow,
  forceWordpressSync,
  getAllAuditEvents,
  getAllMembers,
  getCurrentMembers,
  getOnboardingsToday,
  getFlag,
  getMacAddressesLegacy,
  getMemberAuditTrail,
  getMemberCapabilities,
  getMemberActivityCoverage,
  getMemberAttendanceAnalytics,
  getMemberUsageAnalytics,
  getMemberDevices,
  getMemberInfos,
  getMemberMemberships,
  getMemberSubscriptions,
  getMemberTicketsOrders,
  getMemberAttributes,
  getUsersStats,
  getVotingMembers,
  heartbeat,
  presenceWebhook,
  purchaseWebhook,
  removeMemberMembership,
  removeMemberSubscription,
  removeMemberTicketsOrder,
  syncUserWebhook,
  updateMemberActivity,
  updateMemberBadge,
  updateMemberCapabilities,
  updateMemberMacAddresses,
  addMemberTicketsOrder,
  updateMemberMembership,
  updateMemberSubscription,
  updateMemberTicketsOrder,
  updateMember,
  updatePresence,
  addMemberSubscription
} from './lib/api.js'

import {authRouter, ensureAccess, ensureAdmin, ensureToken, multiAuth} from './lib/auth.js'
import {logAuditTrail} from './lib/models/audit.js'
import {ping} from './lib/ping.js'
import {getAllEvents} from './lib/services/calendar.js'
import {getOpenSpaceSensorsFormattedAsNetatmo, notifyOnSignal} from './lib/services/home-assistant.js'
import {logListenUrls} from './lib/util/tools.js'
import {openParkingBarrier} from './lib/services/portaphone.js'

await mongo.connect()
await cache.load()

const app = express()

app.use(cors({origin: true}))

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1)
}

if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'))
}

app.param('userId', w(async (req, res, next) => {
  const {userId} = req.params

  req.rawUser = await Member.getUserById(userId)

  // Not all users have a wordpressId
  if (!req.rawUser && /^\d+$/.test(userId)) {
    const wordpressId = Number.parseInt(userId, 10)
    req.rawUser = await Member.getUserByWordpressId(wordpressId)
  }

  if (!req.rawUser) {
    throw createHttpError(404, {code: ErrorCode.MEMBER_NOT_FOUND})
  }

  next()
}))

/* Public access */

app.use('/stats', statsRoutes)
app.get('/coworkersNow', w(coworkersNow)) // Legacy

/* General purpose */

app.get('/api/members', w(multiAuth), w(ensureAdmin), w(getAllMembers))
// Declared before /:userId, otherwise the param route would capture "attributes"
app.get('/api/members/attributes', w(multiAuth), w(ensureAdmin), w(getMemberAttributes))
app.get('/api/members/:userId', w(multiAuth), w(ensureAccess), w(getMemberInfos))
app.put('/api/members/:userId', express.json(), w(multiAuth), w(ensureAdmin), w(updateMember))
app.get('/api/members/:userId/audit', w(multiAuth), w(ensureAdmin), w(getMemberAuditTrail))

app.get('/api/members/:userId/analytics/usage', w(multiAuth), w(ensureAccess), w(getMemberUsageAnalytics))
app.get('/api/members/:userId/analytics/attendance', w(multiAuth), w(ensureAccess), w(getMemberAttendanceAnalytics))

app.get('/api/members/:userId/activity', w(multiAuth), w(ensureAccess), w(getMemberActivityCoverage))
app.post('/api/members/:userId/activity', express.json(), w(multiAuth), w(ensureAdmin), w(addMemberActivity))
app.put('/api/members/:userId/activity/:date', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberActivity))

app.get('/api/members/:userId/tickets', w(multiAuth), w(ensureAccess), w(getMemberTicketsOrders))
app.post('/api/members/:userId/tickets', express.json(), w(multiAuth), w(ensureAdmin), w(addMemberTicketsOrder))
app.put('/api/members/:userId/tickets/:ticketId', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberTicketsOrder))
app.delete('/api/members/:userId/tickets/:ticketId', express.json(), w(multiAuth), w(ensureAdmin), w(removeMemberTicketsOrder))

app.get('/api/members/:userId/subscriptions', w(multiAuth), w(ensureAccess), w(getMemberSubscriptions))
app.post('/api/members/:userId/subscriptions', express.json(), w(multiAuth), w(ensureAdmin), w(addMemberSubscription))
app.put('/api/members/:userId/subscriptions/:subscriptionId', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberSubscription))
app.delete('/api/members/:userId/subscriptions/:subscriptionId', express.json(), w(multiAuth), w(ensureAdmin), w(removeMemberSubscription))

app.get('/api/members/:userId/memberships', w(multiAuth), w(ensureAccess), w(getMemberMemberships))
app.post('/api/members/:userId/memberships', express.json(), w(multiAuth), w(ensureAdmin), w(addMemberMembership))
app.put('/api/members/:userId/memberships/:membershipId', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberMembership))
app.delete('/api/members/:userId/memberships/:membershipId', express.json(), w(multiAuth), w(ensureAdmin), w(removeMemberMembership))

app.put('/api/members/:userId/badgeId', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberBadge))
app.get('/api/members/:userId/capabilities', w(multiAuth), w(ensureAdmin), w(getMemberCapabilities))
app.put('/api/members/:userId/capabilities', express.json(), w(multiAuth), w(ensureAdmin), w(updateMemberCapabilities))
app.post('/api/members/:userId/sync-wordpress', w(multiAuth), w(ensureAccess), w(forceWordpressSync))
app.use('/api/members/:userId/devices', w(multiAuth), w(ensureAccess), devicesRoutes)
app.use('/api/members/:userId/push-tokens', w(multiAuth), w(ensureAccess), pushTokensRoutes)

/* Deprecated */
app.get('/api/members/:userId/mac-addresses', w(multiAuth), w(ensureAccess), w(getMemberDevices))
app.put('/api/members/:userId/mac-addresses', express.json(), w(multiAuth), w(ensureAccess), w(updateMemberMacAddresses))

app.get('/api/voting-members', w(multiAuth), w(ensureAdmin), w(getVotingMembers))
app.get('/api/users-stats', w(multiAuth), w(ensureAdmin), w(getUsersStats))
app.get('/api/current-members', w(multiAuth), w(getCurrentMembers))
app.get('/api/onboardings/today', w(multiAuth), w(ensureAdmin), w(getOnboardingsToday))

/* Audit */
app.get('/api/audit', w(multiAuth), w(ensureAdmin), w(getAllAuditEvents))

/* Presences */

app.post('/api/heartbeat', express.urlencoded({extended: false}), w(ensureToken), w(heartbeat))
app.post('/api/mac', express.urlencoded({extended: false}), w(ensureToken), w(getMacAddressesLegacy))
app.post('/api/presence', express.urlencoded({extended: false}), w(ensureToken), w(updatePresence))

/* Webhooks */

app.get('/api/flags/:flagId', express.urlencoded({extended: false}), w(multiAuth), w(ensureAdmin), w(getFlag))
app.post('/api/presence-webhook', express.json(), w(multiAuth), w(ensureAdmin), w(presenceWebhook))
app.post('/api/purchase-webhook', validateAndParseJson, w(purchaseWebhook))
app.post('/api/sync-user-webhook', validateAndParseJson, w(syncUserWebhook))

/* Services */

// @deprecated: alias for /api/on-premise/unlock-gate
app.post('/api/interphone', w(multiAuth), w(ensureAccess), express.json(), w(unlockFrontGate))

app.post('/api/parking', w(multiAuth), w(ensureAccess), w(async (req, res) => {
  if (!req.isAdmin && !req.user?.capabilities.includes('PARKING_ACCESS')) {
    throw createHttpError(403, {code: ErrorCode.PARKING_GATE_FORBIDDEN})
  }

  const {openedAt} = await openParkingBarrier().catch(error => {
    notifyOnSignal(`Impossible d'ouvrir la barrière du parking (${req.user.name}) :\n${error.message}`)
      .catch(notifyError => {
        console.debug('Unable to notify about /parking error', notifyError)
      })
    throw error
  })

  logAuditTrail(req.user, 'PARKING_ACCESS')

  res.send({
    triggered: openedAt,
    // It's actually 45 seconds until it starts to close
    // but we consider 60 seconds as the timeframe to enter
    closed: add(new Date(openedAt), {seconds: 60}).toISOString(),
    timeout: 'PT60S'
  })
}))

app.get('/netatmo/stations', w(async (_req, res) => {
  const sensors = await getOpenSpaceSensorsFormattedAsNetatmo()
  res.send(sensors)
}))

app.use('/api/on-premise', w(multiAuth), onPremiseRoutes)

app.get('/api/calendar/events', w(multiAuth), w(getAllEvents))

/* Util */

app.get('/api/ping', w(ping))
app.post('/api/cache/clear', w(multiAuth), w(ensureAdmin), w(async (_req, res) => {
  await cache.clear()
  res.sendStatus(204)
}))

/* Auth */

if (process.env.OAUTH_ENABLED === '1') {
  setupPassport()
  app.use('/api/auth', authRouter())
} else {
  console.warn('Warning: OAuth is disabled. Users will not be able to login by themself.')
}

app.use(errorHandler)

const port = process.env.PORT || 8000

if (process.env.ON_PREMISE_IPS) {
  setInterval(() => {
    Member.remindMembersWithUndetectedDevices().catch(error => {
      console.error('Unable to remind members with undetected devices', error)
    })
  }, 15 * 60 * 1000)
}

app.listen(port, () => {
  logListenUrls(port)
})
