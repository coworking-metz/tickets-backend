import {chain} from 'lodash-es'

import mongo from '../util/mongo.js'
import {isAfter} from 'date-fns'
import {customAlphabet} from 'nanoid'

const nanoid = customAlphabet('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')

export const MISSING_TICKET_PRICE_IN_EUR = 8

export function formatTicket(ticketOrderFromDatabase) {
  return {
    _id: ticketOrderFromDatabase._id,
    memberId: ticketOrderFromDatabase.memberId,
    orderReference: ticketOrderFromDatabase.orderReference,
    count: ticketOrderFromDatabase.ticketsQuantity,
    purchased: ticketOrderFromDatabase.purchaseDate,
    amount: ticketOrderFromDatabase.price,
    unitAmount: ticketOrderFromDatabase.ticketsQuantity ? ticketOrderFromDatabase.price / ticketOrderFromDatabase.ticketsQuantity : 0,
    // "Journée nomade": one ticket = one day, WordPress sends its date
    isNomad: Boolean(ticketOrderFromDatabase.nomad?.date)
  }
}

export async function getMemberTickets(memberId) {
  const tickets = await mongo.db.collection('tickets')
    .find({memberId})
    .sort({purchaseDate: -1})
    .toArray()
  return chain(tickets)
    .map(t => formatTicket(t))
    .value()
}

export async function getMemberTicketsOrders(memberId) {
  return mongo.db.collection('tickets')
    .find({memberId})
    .sort({purchaseDate: -1})
    .toArray()
}

export async function getMembersTickets(memberIds) {
  const tickets = await mongo.db.collection('tickets')
    .find({memberId: {$in: memberIds}})
    .sort({purchaseDate: -1})
    .toArray()
  return tickets.map(t => formatTicket(t))
}

export async function getTicketsOrdersBetween(from, to) {
  const tickets = await mongo.db.collection('tickets')
    .find({purchaseDate: {$gte: from, $lte: to}})
    .sort({purchaseDate: -1})
    .toArray()
  return tickets.map(t => formatTicket(t))
}

export async function getTicketsOrdersByDate(date) {
  const tickets = await mongo.db.collection('tickets')
    .find({purchaseDate: date})
    .sort({purchaseDate: -1})
    .toArray()
  return chain(tickets)
    .map(t => formatTicket(t))
    .value()
}

/**
 * Adds tickets to a member, both in the modern system and also adds them to the users collection for data consistency.
 *
 * @async
 * @function
 * @param {string} memberId - The ID of the member to add tickets to.
 * @param {number} ticketsQuantity - The number of tickets.
 * @param {Object} purchase - Contains information related to the purchase. This object will be spread into the payload.
 * @param {string} purchase.purchaseDate - The date the purchase was made.
 * @param {number} purchaseQuantity - The number of tickets to be added.
 * @param {Array<{date: string, beneficiary: string|null}>} [purchase.nomads] - For "journée nomade" tickets: the day
 * (and beneficiary) of each ticket, in order. One ticket = one day. Not stored as is: each ticket gets its own `nomad`.
 *
 * @returns {Promise<Array>} An array of promises representing all the async operations.
 * This function does not resolve these promises, so calling code should handle resolution.
 *
 * @throws {MongoError} If there's an error with the MongoDB operation.
 */
export async function addTicketsToMember(memberId, ticketsQuantity, purchase, purchaseQuantity = 1) {
  const {nomads, ...purchaseFields} = purchase
  const payload = {
    _id: null,
    memberId,
    ticketsQuantity, ...purchaseFields
  }

  const payloads = []
  for (let i = 0; i < purchaseQuantity; i++) {
    payload._id = nanoid(17)
    payloads.push({...payload, ...(nomads?.[i] && {nomad: nomads[i]})})
  }

  if (!purchase.migratedFromUsersCollection) {
    await addTicketsToMemberLegacy(memberId, purchase.purchaseDate, purchaseQuantity * ticketsQuantity)
  }

  return Promise.all(payloads.map(async p => {
    await mongo.db.collection('tickets').insertOne(p)
    return p
  }))
}

export async function addTicketsToMemberLegacy(memberId, purchaseDate, quantity) {
  await mongo.db.collection('users').updateOne(
    {_id: memberId},
    {
      $push: {
        'profile.tickets': {
          purchaseDate,
          tickets: quantity
        }
      }
    }
  )
}

/**
 * Store (or change) the day and beneficiary of a "journée nomade" ticket.
 */
export async function setTicketNomad(_id, nomad) {
  await mongo.db.collection('tickets').updateOne({_id}, {$set: {nomad}})
}

export async function updateTicket(_id, set) {
  const updatedTicket = await mongo.db.collection('tickets').findOneAndUpdate(
    {_id},
    {$set: set},
    {returnDocument: 'after'}
  )

  // DEPRECATED - we should avoid updating the users collection directly
  await mongo.db.collection('users').updateOne(
    {
      _id: updatedTicket.value.memberId,
      'profile.tickets.purchaseDate': updatedTicket.value.purchaseDate
    },
    {
      $set: {
        'profile.tickets.$.tickets': set.ticketsQuantity
      }
    }
  ).catch(() => {
    // Ignore errors here - this is just for legacy data consistency
  })

  return updatedTicket.value
}

export async function removeTicket(_id) {
  const removedTicket = await mongo.db.collection('tickets').findOneAndDelete(
    {_id},
    {returnDocument: 'before'}
  )

  // DEPRECATED - we should avoid updating the users collection directly
  await mongo.db.collection('users').updateOne(
    {
      _id: removedTicket.value.memberId,
      'profile.tickets.purchaseDate': removedTicket.value.purchaseDate,
      'profile.tickets.tickets': removedTicket.value.ticketsQuantity
    },
    {
      $pull: {
        'profile.tickets': {
          purchaseDate: removedTicket.value.purchaseDate,
          tickets: removedTicket.value.ticketsQuantity
        }
      }
    }
  )

  return removedTicket.value
}

export function computeTicketsQuantity(tickets, productType) {
  let total = 0
  for (const element of tickets) {
    if (element.productType === productType) {
      total += element.ticketsQuantity
    }
  }

  return total
}

/**
 * Calculate the unit price of a ticket based on its date.
 *
 * @param {Date} date - The date the ticket was purchased.
 * @returns {number} The unit price of the ticket. If the date is after February 1, 2017, the price is 60; otherwise it's 0.
 */
export function ticketUnitPriceByDate(date) {
  let price = 0
  if (isAfter(new Date(date), new Date('2024-04-31'))) {
    price = 8
  } else if (isAfter(new Date(date), new Date('2017-02-01'))) {
    price = 6
  }

  return price
}
