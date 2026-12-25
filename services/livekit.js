import { AccessToken, RoomServiceClient, WebhookReceiver, DataPacket_Kind, TrackSource } from 'livekit-server-sdk'
import { livekitConfig } from '../config/classroom.js'

/**
 * The only file that talks to the media server (LiveKit, self-hosted on AWS —
 * see hidaya-video/). Everything else calls these functions, so the smoke test
 * swaps the room service for a stub with `setRoomServiceForTests` and never
 * needs a running server.
 */

let roomServiceOverride = null
let cachedClient = null
let cachedFor = ''

/** Tests: pass an object with the RoomServiceClient methods used below, or null. */
export function setRoomServiceForTests(stub) {
  roomServiceOverride = stub
}

function roomService() {
  if (roomServiceOverride) return roomServiceOverride
  const c = livekitConfig()
  const key = `${c.apiUrl}|${c.apiKey}`
  if (!cachedClient || cachedFor !== key) {
    cachedClient = new RoomServiceClient(c.apiUrl, c.apiKey, c.apiSecret)
    cachedFor = key
  }
  return cachedClient
}

/**
 * A join token for one person in one room.
 * @param {{identity:string, name:string, room:string, metadata?:object,
 *   canPublish?:boolean, canSubscribe?:boolean, canPublishData?:boolean,
 *   hidden?:boolean, roomAdmin?:boolean, ttlSec?:number}} o
 */
export async function mintToken(o) {
  const c = livekitConfig()
  const at = new AccessToken(c.apiKey, c.apiSecret, {
    identity: o.identity,
    name: o.name || o.identity,
    ttl: o.ttlSec || 3 * 60 * 60,
    metadata: o.metadata ? JSON.stringify(o.metadata) : undefined,
  })
  at.addGrant({
    room: o.room,
    roomJoin: true,
    canPublish: o.canPublish !== false,
    canSubscribe: o.canSubscribe !== false,
    canPublishData: o.canPublishData !== false,
    hidden: Boolean(o.hidden),
    roomAdmin: Boolean(o.roomAdmin),
    // Only camera, microphone and screen share — no custom sources.
    canPublishSources: o.canPublish === false ? [] : undefined,
    canUpdateOwnMetadata: false,
  })
  return at.toJwt()
}

// Everyone in a room counts toward this: the tutor, the student, the AI, every
// listener AND every office Class Wall tab (each one is a hidden connection to
// every running class). At 8, on 25 Dec 2026, rooms filled up with Wall tabs
// and listeners, and LiveKit refused 813 joins ("room has exceeded its max
// participants"), a tutor's own among them. A Wall connection only receives
// two microphones, so a high cap costs little; it is a safety limit, not a seat plan.
export const ROOM_MAX_PARTICIPANTS = 40

/**
 * Create the room if it isn't there; always (re)write its metadata — the AI
 * worker reads its instructions from it, so a settings change made before the
 * room existed still lands. Rooms empty for 10 minutes close themselves.
 */
export async function ensureRoom(name, metadata) {
  const svc = roomService()
  const md = JSON.stringify(metadata || {})
  try {
    await svc.createRoom({ name, emptyTimeout: 10 * 60, departureTimeout: 60, maxParticipants: ROOM_MAX_PARTICIPANTS, metadata: md })
  } catch (err) {
    // createRoom on an existing room returns it; anything else is a real failure.
    throw wrap(err, 'Could not open the classroom')
  }
  try {
    await svc.updateRoomMetadata(name, md)
  } catch { /* metadata already set by createRoom */ }
}

export async function setRoomMetadata(name, metadata) {
  try {
    await roomService().updateRoomMetadata(name, JSON.stringify(metadata || {}))
    return true
  } catch {
    return false // room not open yet — it gets the metadata at creation
  }
}

/** Waiting room → in: grant publish/subscribe to a participant already connected. */
export async function admitParticipant(room, identity, metadata) {
  try {
    await roomService().updateParticipant(room, identity, {
      metadata: metadata ? JSON.stringify(metadata) : undefined,
      permission: { canPublish: true, canSubscribe: true, canPublishData: true },
    })
  } catch (err) {
    throw wrap(err, 'Could not admit them — are they still waiting?')
  }
}

/**
 * Change what someone already in the room may do. `micOnly` limits publishing
 * to the microphone (a whisper never shares a camera or a screen).
 */
export async function updatePermission(room, identity, { canPublish, canSubscribe = true, canPublishData = true, hidden, micOnly = false }) {
  try {
    await roomService().updateParticipant(room, identity, {
      permission: {
        canPublish: Boolean(canPublish),
        canSubscribe,
        canPublishData,
        hidden: Boolean(hidden),
        canPublishSources: canPublish && micOnly ? [TrackSource.MICROPHONE] : [],
      },
    })
  } catch (err) {
    throw wrap(err, 'Could not change their rights in the class')
  }
}

export async function removeParticipant(room, identity) {
  try {
    await roomService().removeParticipant(room, identity)
  } catch (err) {
    throw wrap(err, 'Could not remove them')
  }
}

export async function closeRoom(room) {
  try {
    await roomService().deleteRoom(room)
  } catch { /* already closed */ }
}

/**
 * Who is in a room. null when the server couldn't be asked — callers must not
 * read an outage as "everyone left". A room that no longer exists is empty.
 */
export async function listParticipants(room) {
  try {
    return await roomService().listParticipants(room)
  } catch (err) {
    const msg = String(err?.message || '') + String(err?.code || '')
    if (/not.?found|does not exist|404/i.test(msg)) return []
    return null
  }
}

/** A reliable data message to everyone (or the named identities) in a room. */
export async function sendRoomData(room, payload, { topic, to } = {}) {
  try {
    const data = new TextEncoder().encode(JSON.stringify(payload))
    await roomService().sendData(room, data, DataPacket_Kind.RELIABLE, { topic, destinationIdentities: to })
    return true
  } catch {
    return false
  }
}

/**
 * Verify a LiveKit webhook: the Authorization header is a JWT signed with our
 * API secret whose `sha256` claim must match the raw body. Throws on a bad one.
 */
export async function receiveWebhook(rawBody, authHeader) {
  const c = livekitConfig()
  const receiver = new WebhookReceiver(c.apiKey, c.apiSecret)
  return receiver.receive(rawBody, authHeader)
}

function wrap(err, message) {
  const e = new Error(message)
  e.status = 502
  e.cause = err
  return e
}
