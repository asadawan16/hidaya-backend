import mongoose from 'mongoose'
import ClassSession from '../models/ClassSession.js'
import ClassCall from '../models/ClassCall.js'
import TutorProfile from '../models/TutorProfile.js'
import LeaveRequest from '../models/LeaveRequest.js'
import StudentClassLink from '../models/StudentClassLink.js'
import User from '../models/User.js'
import { logActivity } from '../utils/activityLogger.js'
import { SHIFT_WRAP_HOUR } from '../utils/shiftWindow.js'
import { createNotification } from '../controllers/portalNotificationController.js'
import { emitToUser, emitToStaff, emitToLiveBoard } from '../config/socket.js'
import { tzDateInfo, currentShiftDate, sessionStartMs, sessionEndMs } from '../controllers/portalScheduleController.js'
import { loadState, tutorInRollout } from './classroom.js'

/*
 * Cover classes (Dec 2026, client request). When a tutor is away, someone with
 * `schedule.cover` gives ONE class to another tutor. The class's `tutorId`
 * becomes the cover tutor, so everything that follows the tutor (their My
 * Classes, Start / Log lesson, the video classroom, alerts, pay counts) goes to
 * the person actually teaching. The recurring slot is never touched: the next
 * class is the regular tutor's again.
 *
 * The record lives on the session itself (`originalTutorId`, `cover`,
 * `tutorChanges[]`), not only in the 90-day activity log, so the Cover classes
 * log can always say who covered whom, who decided it, why, and whether the
 * cover tutor acknowledged it.
 *
 * Video classroom: the class goes wherever its CURRENT tutor teaches. Both
 * sides ask the server (the tutor's Join, the student's /my-class page), so
 * they always land in the same place. On Meet the cover tutor is given the
 * student's own meeting link, never their own room.
 */

// Same wording as the frontend's chips (components/cover/coverText.js).
export const COVER_REASONS = {
  tutor_absent: 'Tutor absent',
  tutor_leave: 'Tutor on leave',
  tutor_sick: 'Tutor sick',
  tutor_internet: 'Internet or power problem',
  tutor_busy: 'Busy with other work',
  other: 'Other',
}

export class CoverError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message)
    this.code = code
    this.status = status
    this.extra = extra
  }
}

const isId = (v) => mongoose.isValidObjectId(v)
const toMin = (t) => { const [h, m] = String(t || '').split(':').map(Number); return Number.isFinite(h) ? h * 60 + (m || 0) : null }
const addDays = (iso, n) => { const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const isTail = (t) => { const m = toMin(t); return m != null && m < SHIFT_WRAP_HOUR * 60 }

export function to12(hhmm) {
  const m = toMin(hhmm)
  if (m == null) return ''
  const h = Math.floor(m / 60) % 24
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** The shift-day a session belongs to (after-midnight classes count to the day before). */
export function shiftDateOf(session) {
  const physical = tzDateInfo(new Date(session.date)).dateStr
  return isTail(session.scheduledStart) ? addDays(physical, -1) : physical
}

/** Mongo filter for every class of one shift-day (evening part + after-midnight tail). */
export function shiftFilter(dateStr) {
  const next = addDays(dateStr, 1)
  const wrap = `${String(SHIFT_WRAP_HOUR).padStart(2, '0')}:00`
  return {
    $or: [
      { date: new Date(`${dateStr}T00:00:00.000Z`), scheduledStart: { $gte: wrap } },
      { date: new Date(`${next}T00:00:00.000Z`), scheduledStart: { $lt: wrap } },
    ],
  }
}

function dayLabel(session) {
  const shift = shiftDateOf(session)
  const today = currentShiftDate()
  if (shift === today) return 'today'
  if (shift === addDays(today, 1)) return 'tomorrow'
  const d = new Date(`${shift}T00:00:00Z`)
  return `on ${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}`
}

/** The portal account of a tutor (the one a pop-up and a notification go to). */
export async function tutorUserId(tutorId) {
  if (!tutorId) return null
  const u = await User.findOne({ linkedTutorId: tutorId, status: 'active' }).select('_id').lean()
  if (u) return u._id
  const tp = await TutorProfile.findById(tutorId).select('userId').lean()
  return tp?.userId || null
}

const tutorLabel = (t) => (t ? `${t.name || ''}${t.tutorId ? ` (${t.tutorId})` : ''}`.trim() : 'a tutor')

/**
 * Where this class happens right now: the video classroom (the current tutor is
 * in the rollout) or Google Meet, with the link the STUDENT uses — their class
 * page's link, else the slot's, else the regular tutor's room.
 */
export async function joinInfoFor(session, state = null) {
  const st = state || await loadState().catch(() => null)
  const tutorId = session.tutorId?._id || session.tutorId
  if (st?.on && st?.configured && tutorInRollout(st.settings, tutorId)) return { method: 'classroom', meetLink: '' }
  const studentId = session.studentId?._id || session.studentId
  const link = studentId ? await StudentClassLink.findOne({ student: studentId, isActive: true }).select('url').lean() : null
  let meetLink = link?.url || session.slotId?.meetLink || ''
  if (!meetLink) {
    const regularId = session.originalTutorId?._id || session.originalTutorId || tutorId
    const t = await TutorProfile.findById(regularId).select('meetLink').lean()
    meetLink = t?.meetLink || ''
  }
  return { method: 'meet', meetLink }
}

/** What the screens get for one session's cover. */
export function coverView(s) {
  const covered = Boolean(s.originalTutorId)
  return {
    covered,
    regularTutor: covered ? s.originalTutorId : null,
    reason: s.cover?.reason || null,
    reasonLabel: s.cover?.reason ? COVER_REASONS[s.cover.reason] : null,
    note: s.cover?.note || '',
    byName: s.cover?.byName || '',
    at: s.cover?.at || null,
    acknowledged: Boolean(s.cover?.ackAt),
    ackAt: s.cover?.ackAt || null,
  }
}

const POP = [
  ['studentId', 'name rollNo status'],
  ['tutorId', 'name tutorId meetLink status'],
  ['originalTutorId', 'name tutorId meetLink'],
  ['slotId', 'track tracks meetLink startTime durationMinutes'],
]
const populate = (q) => POP.reduce((acc, [p, sel]) => acc.populate(p, sel), q)

async function loadSession(id) {
  if (!isId(id)) throw new CoverError('not_found', 'Class not found', 404)
  const s = await populate(ClassSession.findById(id)).lean()
  if (!s) throw new CoverError('not_found', 'Class not found', 404)
  return s
}

function assertCoverable(s) {
  if (s.status !== 'scheduled') {
    const why = { started: 'This class has already started', completed: 'This class is already finished', missed: 'This class was marked missed' }[s.status]
    throw new CoverError('not_scheduled', `${why || 'This class cannot be changed'}. The tutor can only be changed before a class starts.`, 409)
  }
  const end = sessionEndMs(s)
  if (end != null && end < Date.now()) throw new CoverError('ended', 'This class time is already over.', 409)
}

// Two classes clash when their times overlap on the clock.
function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd
}

/** The other classes this tutor has at the same time as `s`. */
async function clashesFor(tutorId, s) {
  const start = sessionStartMs(s)
  const end = sessionEndMs(s)
  if (start == null || end == null) return []
  const d = new Date(s.date)
  const near = await ClassSession.find({
    tutorId, _id: { $ne: s._id },
    date: { $gte: new Date(d.getTime() - 86400_000), $lte: new Date(d.getTime() + 86400_000) },
    status: { $in: ['scheduled', 'started'] },
  }).populate('studentId', 'name rollNo').select('date scheduledStart scheduledEnd studentId status').lean()
  return near
    .filter(o => { const os = sessionStartMs(o); const oe = sessionEndMs(o); return os != null && oe != null && overlaps(start, end, os, oe) })
    .map(o => ({ sessionId: String(o._id), student: o.studentId?.name || '', rollNo: o.studentId?.rollNo || '', start: o.scheduledStart, end: o.scheduledEnd }))
}

/**
 * GET /sessions/:id/cover-options. Every active tutor, free ones first: who has
 * a class at the same time, who is on approved leave that day, and how many
 * classes they already teach in this shift.
 */
export async function coverOptions(sessionId) {
  const s = await loadSession(sessionId)
  const shift = shiftDateOf(s)
  const start = sessionStartMs(s)
  const end = sessionEndMs(s)
  const tutors = await TutorProfile.find({ status: 'active' }).select('name tutorId').lean()
  const shiftSessions = await ClassSession.find({ ...shiftFilter(shift), status: { $in: ['scheduled', 'started', 'completed'] } })
    .populate('studentId', 'name rollNo')
    .select('tutorId date scheduledStart scheduledEnd studentId status').lean()
  const dayStart = new Date(`${shift}T00:00:00Z`)
  const leaves = await LeaveRequest.find({
    status: 'approved', tutorId: { $ne: null },
    startDate: { $lte: new Date(dayStart.getTime() + 86400_000 - 1) }, endDate: { $gte: dayStart },
  }).select('tutorId').lean()
  const onLeave = new Set(leaves.map(l => String(l.tutorId)))

  const byTutor = new Map()
  for (const o of shiftSessions) {
    const k = String(o.tutorId)
    if (!byTutor.has(k)) byTutor.set(k, [])
    byTutor.get(k).push(o)
  }
  const current = String(s.tutorId?._id || s.tutorId)
  const regular = String(s.originalTutorId?._id || s.originalTutorId || current)
  const rows = tutors.map(t => {
    const id = String(t._id)
    const mine = byTutor.get(id) || []
    const clashes = mine
      .filter(o => String(o._id) !== String(s._id) && o.status !== 'completed')
      .filter(o => { const os = sessionStartMs(o); const oe = sessionEndMs(o); return start != null && os != null && overlaps(start, end, os, oe) })
      .map(o => ({ student: o.studentId?.name || '', rollNo: o.studentId?.rollNo || '', start: o.scheduledStart, end: o.scheduledEnd }))
    return {
      _id: id, name: t.name, tutorId: t.tutorId || '',
      isCurrent: id === current, isRegular: id === regular,
      free: clashes.length === 0, clashes,
      onLeave: onLeave.has(id),
      classesThisShift: mine.filter(o => String(o._id) !== String(s._id)).length,
    }
  })
  const num = (t) => parseInt(String(t.tutorId).replace(/\D/g, ''), 10) || 999
  rows.sort((a, b) => (a.isCurrent - b.isCurrent) || ((b.free && !b.onLeave) - (a.free && !a.onLeave)) || (a.classesThisShift - b.classesThisShift) || (num(a) - num(b)))
  return { session: await sessionOut(s), tutors: rows }
}

async function sessionOut(s, state = null) {
  return {
    _id: String(s._id),
    date: s.date,
    shiftDate: shiftDateOf(s),
    scheduledStart: s.scheduledStart,
    scheduledEnd: s.scheduledEnd,
    status: s.status,
    attendance: s.attendance || '',
    missedReason: s.missedReason || null,
    student: s.studentId ? { _id: String(s.studentId._id), name: s.studentId.name, rollNo: s.studentId.rollNo || '' } : null,
    tutor: s.tutorId ? { _id: String(s.tutorId._id), name: s.tutorId.name, tutorId: s.tutorId.tutorId || '' } : null,
    cover: coverView(s),
    join: await joinInfoFor(s, state),
  }
}

/**
 * POST /sessions/:id/cover { tutorId, reason, note, force }.
 * Giving the class back to the regular tutor is the same call with their id.
 */
export async function assignCover({ sessionId, toTutorId, reason, note, force, user, req }) {
  const s = await loadSession(sessionId)
  assertCoverable(s)
  if (!isId(toTutorId)) throw new CoverError('bad_request', 'Choose the tutor who will teach this class')
  const to = await TutorProfile.findById(toTutorId).select('name tutorId status').lean()
  if (!to || to.status !== 'active') throw new CoverError('bad_request', 'That tutor is not active')

  const currentId = String(s.tutorId?._id || s.tutorId)
  if (String(to._id) === currentId) throw new CoverError('same_tutor', `${to.name} already teaches this class`)
  const regularId = String(s.originalTutorId?._id || s.originalTutorId || currentId)
  const givingBack = String(to._id) === regularId
  const why = givingBack ? null : (COVER_REASONS[reason] ? reason : null)
  if (!givingBack && !why) throw new CoverError('bad_request', 'Choose why the regular tutor cannot take this class')
  const cleanNote = String(note || '').trim().slice(0, 300)
  if (!givingBack && why === 'other' && !cleanNote) throw new CoverError('bad_request', 'Write a short note for "Other"')

  if (!givingBack && !force) {
    const clashes = await clashesFor(to._id, s)
    if (clashes.length) {
      throw new CoverError('tutor_busy', `${to.name} already has a class at this time`, 409, { clashes })
    }
  }

  const byName = user?.displayName || user?.email || ''
  const now = new Date()
  const entry = {
    fromTutorId: currentId, toTutorId: to._id, kind: givingBack ? 'given_back' : 'cover',
    reason: why || undefined, note: cleanNote || undefined, by: user?._id, byName, at: now,
  }
  const update = givingBack
    ? { $set: { tutorId: to._id }, $unset: { originalTutorId: 1, cover: 1 }, $push: { tutorChanges: entry } }
    : {
        $set: {
          tutorId: to._id, originalTutorId: regularId,
          cover: { reason: why, note: cleanNote || undefined, by: user?._id, byName, at: now },
        },
        $push: { tutorChanges: entry },
      }
  // Claimed against the tutor we read, so two people changing it at once can't
  // both win (the second gets "changed already" and reloads).
  const saved = await ClassSession.findOneAndUpdate(
    { _id: s._id, status: 'scheduled', tutorId: currentId }, update, { new: true },
  )
  if (!saved) throw new CoverError('conflict', 'Someone changed this class a moment ago. Reload and try again.', 409)

  // A classroom room opened early (the student is waiting) keeps the tutor on
  // the call record: the new tutor must be the one who can admit and teach.
  await ClassCall.updateMany({ sessionId: s._id, status: { $ne: 'ended' } }, { $set: { tutorId: to._id } }).catch(() => {})

  const fresh = await loadSession(s._id)
  const state = await loadState().catch(() => null)
  const out = await sessionOut(fresh, state)
  const student = fresh.studentId?.name || 'a student'
  const when = `${to12(fresh.scheduledStart)} ${dayLabel(fresh)}`
  const regular = fresh.originalTutorId || (givingBack ? to : null)
  const previous = await TutorProfile.findById(currentId).select('name tutorId').lean()

  if (givingBack) {
    const tu = await tutorUserId(to._id)
    if (tu) {
      await createNotification({
        userId: tu, type: 'class_cover', title: 'Your class is back with you',
        body: `You teach ${student} at ${when} as usual (it had been given to ${tutorLabel(previous)}).`,
        payload: { sessionId: String(s._id), kind: 'given_back' },
      })
      emitToUser(String(tu), 'class_cover_changed', { sessionId: String(s._id) })
    }
  } else {
    const tu = await tutorUserId(to._id)
    if (tu) {
      await createNotification({
        userId: tu, type: 'class_cover', title: `You have a cover class ${dayLabel(fresh)}`,
        body: `Teach ${student} at ${when} instead of ${tutorLabel(fresh.originalTutorId)}. Please open the portal and press OK.`,
        payload: { sessionId: String(s._id), kind: 'cover' },
      })
      emitToUser(String(tu), 'class_cover_assigned', { sessionId: String(s._id) })
    }
    // The regular tutor hears about it once, when the class first leaves them.
    if (String(currentId) === regularId) {
      const ru = await tutorUserId(regularId)
      if (ru) {
        await createNotification({
          userId: ru, type: 'class_cover', title: 'One of your classes has a cover tutor',
          body: `${tutorLabel(to)} will teach ${student} at ${when}. Your other classes are unchanged.`,
          payload: { sessionId: String(s._id), kind: 'regular' },
        })
        emitToUser(String(ru), 'class_cover_changed', { sessionId: String(s._id) })
      }
    }
  }
  // A cover tutor who loses the class to someone else (or to the regular tutor).
  if (String(currentId) !== regularId) {
    const pu = await tutorUserId(currentId)
    if (pu) {
      await createNotification({
        userId: pu, type: 'class_cover', title: 'A cover class was taken off you',
        body: `You no longer teach ${student} at ${when}. ${tutorLabel(to)} teaches it now.`,
        payload: { sessionId: String(s._id), kind: 'removed' },
      })
      emitToUser(String(pu), 'class_cover_changed', { sessionId: String(s._id) })
    }
  }

  await logActivity({
    level: 'info', category: 'schedule', action: givingBack ? 'class_cover_returned' : 'class_cover_assigned',
    message: givingBack
      ? `${byName}: class of ${student} at ${when} given back to ${tutorLabel(to)} (was covered by ${tutorLabel(previous)})`
      : `${byName}: ${tutorLabel(to)} covers ${student} at ${when} instead of ${tutorLabel(regular)}. Reason: ${COVER_REASONS[why]}${cleanNote ? ` (${cleanNote})` : ''}`,
    req,
    meta: { sessionId: String(s._id), fromTutorId: currentId, toTutorId: String(to._id), regularTutorId: regularId, reason: why, forced: Boolean(force) },
  })
  emitToStaff('class_cover_changed', { sessionId: String(s._id) })
  emitToLiveBoard('live_board_changed', { action: 'cover', sessionId: String(s._id) })
  return out
}

/** POST /sessions/:id/cover/acknowledge — the cover tutor's "OK, I'll take this class". */
export async function acknowledgeCover({ sessionId, user, req }) {
  const s = await loadSession(sessionId)
  const mine = user?.linkedTutorId || (await TutorProfile.findOne({ userId: user?._id }).select('_id').lean())?._id
  if (!mine || String(mine) !== String(s.tutorId?._id)) throw new CoverError('forbidden', 'This class is not yours', 403)
  if (!s.originalTutorId) throw new CoverError('not_cover', 'This is your own class, nothing to acknowledge', 409)
  if (s.cover?.ackAt) return sessionOut(s)

  const now = new Date()
  const last = (s.tutorChanges || []).length - 1
  const set = { 'cover.ackAt': now }
  if (last >= 0) set[`tutorChanges.${last}.ackAt`] = now
  const saved = await ClassSession.findOneAndUpdate({ _id: s._id, tutorId: mine, 'cover.ackAt': { $exists: false } }, { $set: set }, { new: true })
  const fresh = await loadSession(s._id)
  if (!saved) return sessionOut(fresh)

  const student = fresh.studentId?.name || 'a student'
  const when = `${to12(fresh.scheduledStart)} ${dayLabel(fresh)}`
  if (fresh.cover?.by) {
    await createNotification({
      userId: fresh.cover.by, type: 'class_cover_ack', title: `${tutorLabel(fresh.tutorId)} accepted the cover class`,
      body: `They will teach ${student} at ${when}.`,
      payload: { sessionId: String(s._id) },
    })
  }
  await logActivity({
    level: 'info', category: 'schedule', action: 'class_cover_acknowledged',
    message: `${tutorLabel(fresh.tutorId)} acknowledged the cover class of ${student} at ${when}`,
    req, meta: { sessionId: String(s._id), tutorId: String(mine) },
  })
  emitToStaff('class_cover_changed', { sessionId: String(s._id) })
  return sessionOut(fresh)
}

/** GET /cover/mine — the caller's cover classes still waiting for their OK. */
export async function myPendingCovers(user) {
  const mine = user?.linkedTutorId || (await TutorProfile.findOne({ userId: user?._id }).select('_id').lean())?._id
  if (!mine) return []
  const from = new Date(`${currentShiftDate()}T00:00:00Z`)
  const rows = await populate(ClassSession.find({
    tutorId: mine, originalTutorId: { $exists: true }, 'cover.ackAt': { $exists: false },
    status: { $in: ['scheduled', 'started'] }, date: { $gte: from },
  })).sort({ date: 1, scheduledStart: 1 }).limit(20).lean()
  const now = Date.now()
  const state = await loadState().catch(() => null)
  const live = rows.filter(r => { const e = sessionEndMs(r); return e == null || e > now })
  return Promise.all(live.map(r => sessionOut(r, state)))
}

/** GET /cover/day?date= — every class of one shift, for the Cover classes page. */
export async function coverDay(dateStr) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? dateStr : currentShiftDate()
  const rows = await populate(ClassSession.find(shiftFilter(day))).lean()
  const state = await loadState().catch(() => null)
  const sessions = rows.map(r => ({
    _id: String(r._id), date: r.date, scheduledStart: r.scheduledStart, scheduledEnd: r.scheduledEnd,
    status: r.status, attendance: r.attendance || '', missedReason: r.missedReason || null,
    student: r.studentId ? { _id: String(r.studentId._id), name: r.studentId.name, rollNo: r.studentId.rollNo || '' } : null,
    tutor: r.tutorId ? { _id: String(r.tutorId._id), name: r.tutorId.name, tutorId: r.tutorId.tutorId || '' } : null,
    cover: coverView(r),
    classroom: Boolean(state?.on && state?.configured && tutorInRollout(state.settings, r.tutorId?._id)),
    canChange: r.status === 'scheduled' && (sessionEndMs(r) ?? Infinity) > Date.now(),
  }))
  // Evening first, then the after-midnight tail.
  const order = (t) => { const m = toMin(t) ?? 0; return m < SHIFT_WRAP_HOUR * 60 ? m + 1440 : m }
  sessions.sort((a, b) => order(a.scheduledStart) - order(b.scheduledStart))
  return { date: day, today: currentShiftDate(), sessions }
}

/**
 * GET /cover/log — every class that ever had its tutor changed, newest first.
 * One row per class (its latest change), with the full history attached.
 */
export async function coverLog({ dateFrom, dateTo, tutorId, ack, page = 1, limit = 50 }) {
  const q = { 'tutorChanges.0': { $exists: true } }
  const DAY = /^\d{4}-\d{2}-\d{2}$/
  if (DAY.test(String(dateFrom || '')) || DAY.test(String(dateTo || ''))) {
    q.date = {}
    if (DAY.test(String(dateFrom || ''))) q.date.$gte = new Date(`${dateFrom}T00:00:00Z`)
    // +1 day: the after-midnight tail of the last shift is dated the next day.
    if (DAY.test(String(dateTo || ''))) q.date.$lte = new Date(`${addDays(dateTo, 1)}T00:00:00Z`)
  }
  if (isId(tutorId)) q.$or = [{ tutorId }, { originalTutorId: tutorId }, { 'tutorChanges.fromTutorId': tutorId }, { 'tutorChanges.toTutorId': tutorId }]
  if (ack === 'pending') { q.originalTutorId = { $exists: true }; q['cover.ackAt'] = { $exists: false } }
  if (ack === 'done') q['cover.ackAt'] = { $exists: true }
  const lim = Math.max(1, Math.min(200, Number(limit) || 50))
  const pg = Math.max(1, Number(page) || 1)
  const [total, rows] = await Promise.all([
    ClassSession.countDocuments(q),
    populate(ClassSession.find(q)).sort({ date: -1, scheduledStart: -1 }).skip((pg - 1) * lim).limit(lim).lean(),
  ])
  const ids = new Set()
  for (const r of rows) for (const c of r.tutorChanges || []) { ids.add(String(c.fromTutorId)); ids.add(String(c.toTutorId)) }
  const tutors = await TutorProfile.find({ _id: { $in: [...ids].filter(isId) } }).select('name tutorId').lean()
  const tName = new Map(tutors.map(t => [String(t._id), { _id: String(t._id), name: t.name, tutorId: t.tutorId || '' }]))
  const records = rows.map(r => ({
    _id: String(r._id), date: r.date, shiftDate: shiftDateOf(r),
    scheduledStart: r.scheduledStart, scheduledEnd: r.scheduledEnd,
    status: r.status, attendance: r.attendance || '', missedReason: r.missedReason || null,
    lessonLogged: Boolean(r.lessonEntryId),
    student: r.studentId ? { _id: String(r.studentId._id), name: r.studentId.name, rollNo: r.studentId.rollNo || '' } : null,
    tutor: r.tutorId ? { _id: String(r.tutorId._id), name: r.tutorId.name, tutorId: r.tutorId.tutorId || '' } : null,
    cover: coverView(r),
    history: (r.tutorChanges || []).map(c => ({
      kind: c.kind, from: tName.get(String(c.fromTutorId)) || null, to: tName.get(String(c.toTutorId)) || null,
      reason: c.reason || null, reasonLabel: c.reason ? COVER_REASONS[c.reason] || c.reason : null,
      note: c.note || '', byName: c.byName || '', at: c.at, ackAt: c.ackAt || null,
    })),
  }))
  return { records, total, page: pg, pages: Math.max(1, Math.ceil(total / lim)) }
}

/** updateSession's generic tutor edit (a correction): recorded, no pop-up. */
export function editEntry({ fromTutorId, toTutorId, user }) {
  return { fromTutorId, toTutorId, kind: 'edit', by: user?._id, byName: user?.displayName || user?.email || '', at: new Date() }
}
