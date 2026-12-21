import crypto from 'crypto'
import { aiSecret, entitledFeatures } from '../config/classroom.js'
import {
  ClassroomError, handleWebhookEvent, ingestAiEvents, roomCaller, roomState, admit, removeFromRoom,
  endFromRoom, postChat, leaveIdle, whisper, pointOut, recordDeviceEvents, loadState, joinSession, currentClassroomSessionFor, studentInClassroomOnly,
} from '../services/classroom.js'
import { receiveWebhook } from '../services/livekit.js'
import StudentClassLink from '../models/StudentClassLink.js'
import { uploadUrl, recordingDone } from '../services/classRecordings.js'

/**
 * The classroom's server-to-server and in-room endpoints (/api/classroom), and
 * the no-login student-link join (/api/class-links/student/:token/classroom).
 *
 *   POST /webhook     LiveKit → us. Raw body; signed JWT in Authorization.
 *   POST /ai/events   classroom-ai worker → us. Bearer CLASSROOM_AI_SECRET.
 *   /room/*           a browser in a class. Bearer = the LiveKit token we issued
 *                     for that class, so the portal and the no-login student
 *                     page use the same calls and nobody else can.
 */

function fail(res, err) {
  if (err instanceof ClassroomError) {
    const { code, message, status, ...extra } = err
    return res.status(status).json({ error: message, code, ...extra })
  }
  if (err?.status) return res.status(err.status).json({ error: err.message })
  console.error('[classroom]', err)
  return res.status(500).json({ error: 'Server error' })
}

// POST /api/classroom/webhook (express.raw)
export async function webhook(req, res) {
  if (!entitledFeatures().has('classroom')) return res.status(404).end()
  let ev
  try {
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '')
    ev = await receiveWebhook(body, req.get('Authorization') || req.get('Authorize'))
  } catch {
    return res.status(401).json({ error: 'Bad signature' })
  }
  // Record, then ack: events for one room are applied in order (per-room lock),
  // and a few database writes are well inside LiveKit's timeout. A failure is
  // still acked — a retry would only repeat it — and the job's reconcile with
  // the media server repairs anything it missed.
  try {
    await handleWebhookEvent(ev)
  } catch (err) {
    console.error('[classroom] webhook handling failed:', err.message)
  }
  res.json({ ok: true })
}

function aiAuthorised(req) {
  const secret = aiSecret()
  const got = String(req.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  if (!secret || !got) return false
  const a = Buffer.from(secret)
  const b = Buffer.from(got)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// POST /api/classroom/ai/events  { room, events: [...] }
export async function aiEvents(req, res) {
  if (!aiAuthorised(req)) return res.status(401).json({ error: 'Unauthorised' })
  if (!entitledFeatures().has('classroom')) return res.json({ ok: true, ignored: 'classroom_off' })
  try {
    const room = String(req.body?.room || '')
    const events = Array.isArray(req.body?.events) ? req.body.events : []
    if (!room.startsWith('cls_')) return res.status(400).json({ error: 'room required' })
    res.json(await ingestAiEvents(room, events))
  } catch (err) { fail(res, err) }
}

// POST /api/classroom/ai/recording/upload-url  { roomName, seconds, bytes } → { url, key }
export async function aiRecordingUploadUrl(req, res) {
  if (!aiAuthorised(req)) return res.status(401).json({ error: 'Unauthorised' })
  if (!entitledFeatures().has('recording')) return res.status(404).json({ error: 'Not found' })
  try {
    const b = req.body || {}
    res.json(await uploadUrl(b.roomName, { seconds: b.seconds, bytes: b.bytes }))
  } catch (err) { fail(res, err) }
}

// POST /api/classroom/ai/recording/done  { roomName, key, seconds, bytes }
export async function aiRecordingDone(req, res) {
  if (!aiAuthorised(req)) return res.status(401).json({ error: 'Unauthorised' })
  if (!entitledFeatures().has('recording')) return res.status(404).json({ error: 'Not found' })
  try {
    const b = req.body || {}
    res.json(await recordingDone(b.roomName, { key: b.key, seconds: b.seconds, bytes: b.bytes }))
  } catch (err) { fail(res, err) }
}

// ── In-room (Bearer = LiveKit token) ───────────────────────────────────────

async function caller(req) {
  if (!entitledFeatures().has('classroom')) throw new ClassroomError('classroom_off', 'Not found', 404)
  return roomCaller(req.get('Authorization'))
}

export async function getRoomState(req, res) {
  try { res.json(await roomState(await caller(req))) } catch (err) { fail(res, err) }
}

export async function roomChat(req, res) {
  try { res.json(await postChat(await caller(req), req.body?.text)) } catch (err) { fail(res, err) }
}

export async function roomAdmit(req, res) {
  try { res.json(await admit(await caller(req), String(req.body?.identity || ''))) } catch (err) { fail(res, err) }
}

export async function roomRemove(req, res) {
  try { res.json(await removeFromRoom(await caller(req), String(req.body?.identity || ''))) } catch (err) { fail(res, err) }
}

export async function roomWhisper(req, res) {
  try { res.json(await whisper(await caller(req), req.body?.on !== false, req.body?.to)) } catch (err) { fail(res, err) }
}

export async function roomPoint(req, res) {
  try { res.json(await pointOut(await caller(req), req.body || {})) } catch (err) { fail(res, err) }
}

// The page's own report of its devices and connection (also sent after a drop,
// and as the tab closes, so a token from a room just left still counts).
export async function roomDevice(req, res) {
  try { res.json(await recordDeviceEvents(await caller(req), req.body || {})) } catch (err) { fail(res, err) }
}

export async function roomIdle(req, res) {
  try { res.json(await leaveIdle(await caller(req))) } catch (err) { fail(res, err) }
}

export async function roomEnd(req, res) {
  try { res.json(await endFromRoom(await caller(req))) } catch (err) { fail(res, err) }
}

// ── Student link pages (no login; the link token is the credential) ────────

async function findLink(token) {
  const t = String(token || '').trim()
  if (!t) return null
  const exact = await StudentClassLink.findOne({ token: t }).lean()
  if (exact) return exact
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return StudentClassLink.findOne({ token: new RegExp(`^${escaped}$`, 'i') }).lean()
}

// GET /api/class-links/student/:token/classroom — is there a classroom class now?
export async function studentLinkClassroom(req, res) {
  try {
    if (!entitledFeatures().has('classroom')) return res.json({ available: false })
    const link = await findLink(req.params.token)
    if (!link || !link.isActive) return res.json({ available: false })
    const state = await loadState()
    const next = await currentClassroomSessionFor(link.student, state)
    if (next) return res.json({ available: true, ...next })
    // No class on, but every class of theirs is in the classroom: the page goes
    // there ("No class right now") rather than to an old meeting link.
    if (await studentInClassroomOnly(link.student, state)) return res.json({ available: true, sessionId: null, open: false })
    res.json({ available: false })
  } catch (err) { fail(res, err) }
}

// POST /api/class-links/student/:token/classroom/join
export async function studentLinkJoin(req, res) {
  try {
    if (!entitledFeatures().has('classroom')) return res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    const link = await findLink(req.params.token)
    if (!link || !link.isActive) return res.status(404).json({ error: 'This class link is not active', code: 'not_found' })
    const state = await loadState()
    // Google Meet backup on: the page goes back to the class's Meet link.
    if (state.settings?.meetBackup?.on) return res.status(409).json({ error: 'Classes are using Google Meet for now', code: 'not_in_rollout', meetBackup: true, fallbackUrl: link.url || '' })
    const next = await currentClassroomSessionFor(link.student, state)
    if (!next) return res.status(409).json({ error: 'There is no class in the classroom right now', code: 'no_class' })
    if (!next.open) return res.status(409).json({ error: 'The classroom opens a few minutes before your class', code: 'not_open_yet', opensAt: next.opensAt, startsAt: next.startsAt })
    const out = await joinSession(next.sessionId, { kind: 'student', via: 'link' })
    // The no-login page never needs the tutor's personal meeting link.
    res.json({ ...out, fallbackUrl: link.url || '' })
  } catch (err) { fail(res, err) }
}
