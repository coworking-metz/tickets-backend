import process from 'node:process'
import test from 'ava'
import {MongoMemoryServer} from 'mongodb-memory-server'

import mongo from '../util/mongo.js'

process.env.ON_PREMISE_IPS = '203.0.113.42, 2001:db8:1234::/56'
const {isOnPremiseIp} = await import('../util/on-premise.js')
const {markSeenOnPremise, remindMembersWithUndetectedDevices} = await import('../models/member.js')

/* MongoDB testing stuff */

let mongod

async function cleanMongoContext() {
  if (mongo.client) {
    await mongo.disconnect(true)
  }

  if (mongod) {
    await mongod.stop()
  }
}

async function initMongoContext() {
  await cleanMongoContext()

  mongod = await MongoMemoryServer.create()
  await mongo.connect(mongod.getUri())
}

test.before('start server', initMongoContext)
test.after.always('cleanup', cleanMongoContext)

/* End of MongoDB testing stuff */

test('isOnPremiseIp', t => {
  t.true(isOnPremiseIp('203.0.113.42'))
  t.true(isOnPremiseIp('::ffff:203.0.113.42'))
  t.true(isOnPremiseIp('2001:db8:1234:ff::1'))
  t.false(isOnPremiseIp('203.0.113.43'))
  t.false(isOnPremiseIp('2001:db8:1235::1'))
  t.false(isOnPremiseIp(undefined))
})

const now = new Date('2026-12-26T14:00:00.000Z')
const iso = date => new Date(date).toISOString()

async function insertUser(_id, profile = {}) {
  await mongo.db.collection('users').insertOne({_id, email: `${_id}@example.com`, firstName: _id, profile})
}

async function getProfileField(_id, field) {
  const user = await mongo.db.collection('users').findOne({_id})
  return user.profile[field]
}

test.serial('markSeenOnPremise / keeps the first sighting of the day', async t => {
  await insertUser('seen-once')

  await markSeenOnPremise('seen-once', new Date('2026-12-26T09:00:00.000Z'))
  await markSeenOnPremise('seen-once', new Date('2026-12-26T11:00:00.000Z'))
  t.is(await getProfileField('seen-once', 'onPremiseIpSeenAt'), '2026-12-26T09:00:00.000Z')

  await markSeenOnPremise('seen-once', new Date('2026-12-27T09:00:00.000Z'))
  t.is(await getProfileField('seen-once', 'onPremiseIpSeenAt'), '2026-12-27T09:00:00.000Z')
})

test.serial('remindMembersWithUndetectedDevices', async t => {
  await insertUser('undetected', {onPremiseIpSeenAt: iso('2026-12-26T10:00:00Z'), heartbeat: iso('2026-12-20T10:00:00Z')})
  await insertUser('never-detected', {onPremiseIpSeenAt: iso('2026-12-26T10:00:00Z'), heartbeat: null})
  await insertUser('detected', {onPremiseIpSeenAt: iso('2026-12-26T10:00:00Z'), heartbeat: iso('2026-12-26T10:05:00Z')})
  await insertUser('just-arrived', {onPremiseIpSeenAt: iso('2026-12-26T13:50:00Z')})
  await insertUser('reminded-today', {onPremiseIpSeenAt: iso('2026-12-26T10:00:00Z'), undetectedDevicesReminderSentAt: iso('2026-12-26T10:30:00Z')})
  await insertUser('reminded-yesterday', {onPremiseIpSeenAt: iso('2026-12-26T10:00:00Z'), undetectedDevicesReminderSentAt: iso('2026-12-25T10:30:00Z')})

  await remindMembersWithUndetectedDevices(now)

  t.is(await getProfileField('undetected', 'undetectedDevicesReminderSentAt'), iso(now))
  t.is(await getProfileField('never-detected', 'undetectedDevicesReminderSentAt'), iso(now))
  t.is(await getProfileField('detected', 'undetectedDevicesReminderSentAt'), undefined)
  t.is(await getProfileField('just-arrived', 'undetectedDevicesReminderSentAt'), undefined)
  t.is(await getProfileField('reminded-today', 'undetectedDevicesReminderSentAt'), iso('2026-12-26T10:30:00Z'))
  t.is(await getProfileField('reminded-yesterday', 'undetectedDevicesReminderSentAt'), iso(now))
})
