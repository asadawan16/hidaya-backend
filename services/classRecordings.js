import crypto from 'crypto'
import ClassCall from '../models/ClassCall.js'
import ClassroomSettings from '../models/ClassroomSettings.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import { recordingStore, RECORDING_PREFIX } from '../config/recordingStore.js'
import { ClassroomError } from './classroom.js'

/**
 * Class audio recordings (Dec 2026, client: "for quality").
 *
 * The AI worker (hidaya-video/classroom-ai, recording.py) mixes the tutor's and
 * the student's microphones while the class runs. When it leaves the room it
 * asks for an upload URL (uploadUrl), PUTs the Opus file straight to storage
 * and reports it (recordingDone); the call keeps one part per upload in
 * ClassCall.recordings. Nobody gets a stored link: listening signs one for ten
 * minutes (recordingUrl). Parts past `expiresAt` (at most 30 days) are deleted
 * from storage by purgeExpiredRecordings and kept as `deleted`, so the class
 * report says when.
 */

const DAY = 86400_000
const MAX_RETENTION_DAYS = 30
const MAX_SECONDS = 4 * 3600
const MAX_BYTES = 200 * 1024 * 1024

async function retentionDays() {
  const s = await ClassroomSettings.getSettings()
  const d = Number(s.recording?.retentionDays) || MAX_RETENTION_DAYS
  return Math.min(MAX_RETENTION_DAYS, Math.max(1, Math.round(d)))
}

const callOfRoom = (roomName) => ClassCall.findOne({ roomName: String(roomName || '') })

/** The worker asks where to put a finished recording. */
export async function uploadUrl(roomName, { seconds, bytes } = {}) {
  const call = await callOfRoom(roomName)
  if (!call) throw new ClassroomError('not_found', 'No such class', 404)
  if (!call.features?.ai?.record) throw new ClassroomError('not_recorded', 'This class is not recorded', 409)
  if (!(Number(bytes) > 0) || Number(bytes) > MAX_BYTES || Number(seconds) > MAX_SECONDS) {
    throw new ClassroomError('bad_size', 'Recording size out of range', 400)
  }
  const store = recordingStore()
  if (!store.configured()) throw new ClassroomError('no_storage', 'Recording storage is not set up', 503)
  const at = new Date()
  const month = at.toISOString().slice(0, 7)
  const key = `${RECORDING_PREFIX}${month}/${call._id}-${crypto.randomBytes(6).toString('hex')}.ogg`
  return { url: await store.presignPut(key, 'audio/ogg'), key }
}

/** The worker uploaded it. Idempotent on the key (a retried report is one part). */
export async function recordingDone(roomName, { key, seconds, bytes } = {}) {
  const call = await callOfRoom(roomName)
  if (!call) throw new ClassroomError('not_found', 'No such class', 404)
  const k = String(key || '')
  if (!k.startsWith(RECORDING_PREFIX) || !k.includes(`/${call._id}-`) || !k.endsWith('.ogg')) {
    throw new ClassroomError('bad_key', 'That is not this class\'s recording', 400)
  }
  if (call.recordings?.some(r => r.key === k)) return { ok: true, duplicate: true }
  const at = new Date()
  const days = await retentionDays()
  const part = {
    key: k,
    seconds: Math.max(0, Math.min(MAX_SECONDS, Math.round(Number(seconds) || 0))),
    bytes: Math.max(0, Math.min(MAX_BYTES, Math.round(Number(bytes) || 0))),
    at,
    expiresAt: new Date(at.getTime() + days * DAY),
    status: 'ready',
  }
  // $push, not load-modify-save: the room's other writers (webhooks, AI batches) never collide with it.
  const res = await ClassCall.updateOne({ _id: call._id, 'recordings.key': { $ne: k } }, { $push: { recordings: part } })
  return { ok: true, duplicate: !res.modifiedCount }
}

/** What a report shows of a call's recordings (never a link). */
export function recordingsView(call) {
  return (call?.recordings || []).map(r => ({
    id: String(r._id),
    seconds: r.seconds || 0,
    bytes: r.bytes || 0,
    at: r.at,
    expiresAt: r.expiresAt,
    status: r.status,
    deletedAt: r.deletedAt || null,
  }))
}

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const daysLeft = (expiresAt, now = Date.now()) => Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / DAY))

/**
 * Classes with a recording still kept, newest first.
 *   { from, to } ISO days (the class time), q (tutor, student or roll no.), tutorId, page
 */
export async function listRecordings({ from, to, q, tutorId, page = 1, limit = 30 } = {}) {
  const nowDate = new Date()
  const match = { recordings: { $elemMatch: { status: 'ready', expiresAt: { $gt: nowDate } } } }
  const range = {}
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(from || ''))) range.$gte = new Date(`${from}T00:00:00+05:00`)
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(to || ''))) range.$lt = new Date(new Date(`${to}T00:00:00+05:00`).getTime() + DAY)
  if (range.$gte || range.$lt) match.scheduledAt = range
  if (/^[a-f0-9]{24}$/i.test(String(tutorId || ''))) match.tutorId = tutorId
  const text = String(q || '').trim().slice(0, 60)
  if (text) {
    const rx = new RegExp(escapeRx(text), 'i')
    const [students, tutors] = await Promise.all([
      Student.find({ $or: [{ name: rx }, { rollNo: rx }] }).select('_id').limit(300).lean(),
      TutorProfile.find({ $or: [{ name: rx }, { tutorId: rx }] }).select('_id').limit(100).lean(),
    ])
    match.$or = [{ studentId: { $in: students.map(s => s._id) } }, { tutorId: { $in: tutors.map(t => t._id) } }]
  }
  const size = Math.min(100, Math.max(1, Number(limit) || 30))
  const skip = (Math.max(1, Number(page) || 1) - 1) * size
  const [rows, total] = await Promise.all([
    ClassCall.find(match).sort({ scheduledAt: -1, createdAt: -1 }).skip(skip).limit(size)
      .select('sessionId studentId tutorId scheduledAt scheduledEndAt status recordings')
      .populate('studentId', 'name rollNo').populate('tutorId', 'name tutorId').lean(),
    ClassCall.countDocuments(match),
  ])
  const now = Date.now()
  return {
    total,
    page: Math.max(1, Number(page) || 1),
    pages: Math.max(1, Math.ceil(total / size)),
    retentionDays: await retentionDays(),
    rows: rows.map(c => {
      const parts = (c.recordings || []).filter(r => r.status === 'ready' && new Date(r.expiresAt) > nowDate)
      return {
        callId: String(c._id),
        sessionId: String(c.sessionId),
        scheduledAt: c.scheduledAt,
        scheduledEndAt: c.scheduledEndAt,
        student: c.studentId ? { name: c.studentId.name, rollNo: c.studentId.rollNo || '' } : null,
        tutor: c.tutorId ? { id: String(c.tutorId._id), name: c.tutorId.name, tutorId: c.tutorId.tutorId || '' } : null,
        seconds: parts.reduce((n, r) => n + (r.seconds || 0), 0),
        daysLeft: Math.min(...parts.map(r => daysLeft(r.expiresAt, now))),
        parts: parts.map(r => ({ id: String(r._id), seconds: r.seconds || 0, at: r.at, expiresAt: r.expiresAt, daysLeft: daysLeft(r.expiresAt, now) })),
      }
    }),
  }
}

/** A ten-minute link to listen to one part. */
export async function recordingUrl(callId, partId) {
  if (!/^[a-f0-9]{24}$/i.test(String(callId)) || !/^[a-f0-9]{24}$/i.test(String(partId))) {
    throw new ClassroomError('not_found', 'Recording not found', 404)
  }
  const call = await ClassCall.findById(callId).select('recordings').lean()
  const part = call?.recordings?.find(r => String(r._id) === String(partId))
  if (!part) throw new ClassroomError('not_found', 'Recording not found', 404)
  if (part.status !== 'ready' || (part.expiresAt && new Date(part.expiresAt) <= new Date())) {
    throw new ClassroomError('deleted', 'This recording has been deleted', 410)
  }
  return { url: await recordingStore().presignGet(part.key), expiresInSec: 600 }
}

let purging = false
/**
 * Delete every part whose time is up, from storage and as a link. A storage
 * error leaves the part for the next run. Returns how many were deleted.
 */
export async function purgeExpiredRecordings(now = new Date()) {
  if (purging) return 0
  purging = true
  let n = 0
  try {
    const store = recordingStore()
    const calls = await ClassCall.find({ recordings: { $elemMatch: { status: 'ready', expiresAt: { $lte: now } } } })
      .select('recordings').limit(500).lean()
    for (const c of calls) {
      for (const r of c.recordings || []) {
        if (r.status !== 'ready' || !r.expiresAt || new Date(r.expiresAt) > now) continue
        try {
          await store.remove(r.key)
        } catch (err) {
          console.error('[recordings] delete failed, will retry:', r.key, err.message)
          continue
        }
        await ClassCall.updateOne({ _id: c._id, 'recordings._id': r._id }, { $set: { 'recordings.$.status': 'deleted', 'recordings.$.deletedAt': new Date() } })
        n++
      }
    }
    if (n) console.log(`[recordings] deleted ${n} expired recording(s)`)
  } catch (err) {
    console.error('[recordings] retention job:', err.message)
  } finally {
    purging = false
  }
  return n
}

/** When the retention is shortened, parts already kept are cut to the new limit too. */
export async function applyRetention(days) {
  const d = Math.min(MAX_RETENTION_DAYS, Math.max(1, Math.round(Number(days) || MAX_RETENTION_DAYS)))
  const calls = await ClassCall.find({ 'recordings.status': 'ready' }).select('recordings').lean()
  for (const c of calls) {
    for (const r of c.recordings || []) {
      if (r.status !== 'ready') continue
      const limit = new Date(new Date(r.at).getTime() + d * DAY)
      if (!r.expiresAt || limit < new Date(r.expiresAt)) {
        await ClassCall.updateOne({ _id: c._id, 'recordings._id': r._id }, { $set: { 'recordings.$.expiresAt': limit } })
      }
    }
  }
}
