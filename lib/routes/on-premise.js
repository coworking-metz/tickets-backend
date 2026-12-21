import process from 'node:process'
import {Router, json} from 'express'

import w from '../util/w.js'

import * as HomeAssistant from '../services/home-assistant.js'
import {add, formatISODuration, intervalToDuration} from 'date-fns'
import {utcToZonedTime} from 'date-fns-tz'
import createHttpError from 'http-errors'
import {ErrorCode} from '../util/errors.js'
import {logAuditTrail} from '../models/audit.js'
import {ensureAccess, ensureAttending} from '../auth.js'

const SUPPORTED_LOCATIONS = new Set(['POULAILLER', 'PTI_POULAILLER', 'DECK', 'HUB'])

export const unlockFrontGate = async (req, res) => {
  if (!req.isAdmin && !req.user?.capabilities.includes('UNLOCK_GATE')) {
    throw createHttpError(403, {code: ErrorCode.DOOR_UNLOCK_FORBIDDEN})
  }

  const hourStart = Number.parseInt(process.env.GATE_OPEN_HOUR_START || '7', 10)
  const hourEnd = Number.parseInt(process.env.GATE_OPEN_HOUR_END || '23', 10)

  const now = new Date()
  const nowParis = utcToZonedTime(now, 'Europe/Paris')
  const currentHour = nowParis.getHours()

  if (currentHour < hourStart || currentHour >= hourEnd) {
    throw createHttpError(403, {code: ErrorCode.DOOR_UNLOCK_OUTSIDE_HOURS, params: {start: `${hourStart}`.padStart(2, '0'), end: `${hourEnd}`.padStart(2, '0')}})
  }

  const duration = Number(req.body?.duration)
  const durationInMs = Number.isNaN(duration) ? 3000 : duration

  await HomeAssistant.unlockGate(durationInMs).catch(error => {
    HomeAssistant.notifyOnSignal(`Impossible de déverrouiller la porte (${req.user.name}) :\n${error.message}`)
      .catch(notifyError => {
        console.debug('Unable to notify about /unlock-gate error', notifyError)
      })
    throw error
  })

  logAuditTrail(req.user, 'UNLOCK_GATE', {
    durationInMs
  })

  res.send({
    triggered: now.toISOString(),
    locked: add(now, {seconds: durationInMs / 1000}).toISOString(),
    timeout: formatISODuration(intervalToDuration({start: 0, end: durationInMs}))
  })
}

async function createRoutes() {
  const router = new Router()

  router.get('', w(async (_req, res) => {
    res.send(await HomeAssistant.getCurrentState())
  }))

  router.post('/unlock-gate', w(ensureAccess), json(), w(unlockFrontGate))

  router.get('/unlock-gate/options', w(ensureAccess), w(async (_req, res) => {
    const identifier = process.env.UNLOCK_GATE_BEACON_IDENTIFIER
    const uuid = process.env.UNLOCK_GATE_BEACON_UUID
    const major = process.env.UNLOCK_GATE_BEACON_MAJOR
    const minor = process.env.UNLOCK_GATE_BEACON_MINOR

    if (!identifier || !uuid || !major || !minor) {
      throw createHttpError(501, {code: ErrorCode.SERVICE_NOT_CONFIGURED})
    }

    res.send({
      beaconRegion: {
        identifier,
        uuid,
        major: Number.parseInt(major, 10),
        minor: Number.parseInt(minor, 10)
      }
    })
  }))

  router.get('/phone-booths/occupation', w(async (req, res) => {
    res.send(await HomeAssistant.getPhoneBoothsOccupation())
  }))

  router.post('/deck-door/unlock', w(ensureAccess), w(async (req, res) => {
    if (!req.user?.capabilities.includes('UNLOCK_DECK_DOOR')) {
      throw createHttpError(403, {code: ErrorCode.DOOR_UNLOCK_FORBIDDEN})
    }

    await HomeAssistant.unlockDeckDoor()

    logAuditTrail(req.user, 'UNLOCK_DECK_DOOR')

    const now = new Date()
    res.send({
      triggered: now.toISOString(),
      locked: add(now, {seconds: 60}).toISOString(),
      timeout: 'PT60S'
    })
  }))

  router.post('/air-conditioners/:id/turn-on', w(ensureAttending('poulailler')), w(async (req, res) => {
    if (!req.user?.capabilities.includes('AIR_CONDITIONING_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.AIR_CONDITIONER_FORBIDDEN})
    }

    const {id} = req.params
    if (!HomeAssistant.AIR_CONDITIONER_ENTITY_IDS[id]) {
      throw createHttpError(400, {code: ErrorCode.AIR_CONDITIONER_NOT_FOUND, params: {id}})
    }

    const airConditioner = await HomeAssistant.setAirConditioningActive(id, true)

    logAuditTrail(req.user, 'AIR_CONDITIONER_TURN_ON', {
      airConditioner
    })

    res.send(airConditioner)
  }))

  router.post('/air-conditioners/:id/turn-off', w(ensureAttending('poulailler')), w(async (req, res) => {
    if (!req.user?.capabilities.includes('AIR_CONDITIONING_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.AIR_CONDITIONER_FORBIDDEN})
    }

    const {id} = req.params
    if (!HomeAssistant.AIR_CONDITIONER_ENTITY_IDS[id]) {
      throw createHttpError(400, {code: ErrorCode.AIR_CONDITIONER_NOT_FOUND, params: {id}})
    }

    const airConditioner = await HomeAssistant.setAirConditioningActive(id, false)

    logAuditTrail(req.user, 'AIR_CONDITIONER_TURN_OFF', {
      airConditioner
    })

    res.send(airConditioner)
  }))

  router.post('/air-conditioners/:id/target-temperature', w(ensureAttending('poulailler')), json(), w(async (req, res) => {
    if (!req.user?.capabilities.includes('AIR_CONDITIONING_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.AIR_CONDITIONER_FORBIDDEN})
    }

    const {id} = req.params
    if (!HomeAssistant.AIR_CONDITIONER_ENTITY_IDS[id]) {
      throw createHttpError(400, {code: ErrorCode.AIR_CONDITIONER_NOT_FOUND, params: {id}})
    }

    const {temperature} = req.body
    const {min, max} = HomeAssistant.AIR_CONDITIONER_TARGET_TEMPERATURE_RANGE
    if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < min || temperature > max) {
      throw createHttpError(400, {code: ErrorCode.INVALID_TARGET_TEMPERATURE, params: {min, max}})
    }

    const airConditioner = await HomeAssistant.setAirConditioningTargetTemperature(id, temperature)

    logAuditTrail(req.user, 'AIR_CONDITIONER_SET_TARGET_TEMPERATURE', {
      airConditioner
    })

    res.send(airConditioner)
  }))

  router.get('/key-box/storage/code', w(ensureAccess), w(async (req, res) => {
    if (!req.user?.capabilities.includes('STORAGE_KEYS_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.KEY_BOX_FORBIDDEN})
    }

    const code = process.env.KEY_BOX_CODE_STORAGE
    if (!code) {
      throw createHttpError(501, {code: ErrorCode.KEY_BOX_NOT_CONFIGURED})
    }

    logAuditTrail(req.user, 'STORAGE_KEYS_ACCESS')

    res.send({code})
  }))

  router.get('/key-box/:location?/code', w(ensureAccess), w(async (req, res) => {
    if (!req.user?.capabilities.includes('KEYS_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.KEY_BOX_FORBIDDEN})
    }

    const location = (req.params.location || 'POULAILLER').replaceAll('-', '_').toUpperCase()
    if (!SUPPORTED_LOCATIONS.has(location)) {
      throw createHttpError(400, {code: ErrorCode.KEY_BOX_NOT_SUPPORTED, params: {location}})
    }

    const code = process.env[`KEY_BOX_CODE_${location}`]
    if (!code) {
      throw createHttpError(501, {code: ErrorCode.KEY_BOX_NOT_CONFIGURED})
    }

    logAuditTrail(req.user, `KEYS_ACCESS_${location}`)

    res.send({code})
  }))

  router.get('/wifi/credentials', w(ensureAccess), w(async (req, res) => {
    if (!req.user?.capabilities.includes('WIFI_CREDENTIALS_ACCESS')) {
      throw createHttpError(403, {code: ErrorCode.WIFI_FORBIDDEN})
    }

    const ssid = process.env.WIFI_CREDENTIALS_SSID
    const password = process.env.WIFI_CREDENTIALS_PASSWORD
    if (!ssid || !password) {
      throw createHttpError(501, {code: ErrorCode.WIFI_NOT_CONFIGURED})
    }

    logAuditTrail(req.user, 'WIFI_CREDENTIALS_ACCESS')

    res.send({ssid, password})
  }))

  return router
}

const routes = await createRoutes()
export default routes

