import ClassSession from '../models/ClassSession.js'
import ClassCall from '../models/ClassCall.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import User from '../models/User.js'
import LessonSettings from '../models/LessonSettings.js'
import { createNotification, notifyRoles } from '../controllers/portalNotificationController.js'
import { emitToLiveBoard } from '../config/socket.js'
import { sessionEndMs, isAwayOn } from '../controllers/portalScheduleController.js'
import { SHIFT_WRAP_HOUR } from '../utils/shiftWindow.js'
import { markMissed, classWhen } from '../utils/sessionMissed.js'

/**
 * Auto-missed classes (Phase 2, A8). A class nobody acted on — still
 * `scheduled` `autoMarkAfterMinutes` (default 3 h) after its end — is marked
 * missed so attendance stops showing it as "upcoming" for ever:
 *   • the student was on leave or had left → `student_leave`
 *   • in the video classroom the student came and the tutor never did → `tutor_absent`
 *   • otherwise → `not_started` (nobody knows who was absent, so it never
 *     counts against the student)
 * A `started` class is never touched (autoCompleteOverrunSessions owns those),
 * and neither is anything the tutor already completed or marked.
 *
 * Off until `LessonSettings.missed.jobEnabled` is switched on (after the
 * client has checked the preview on Lesson settings — plan §10.5). Once on, it
 * only marks classes that ended after it was switched on (`missed.enabledAt`),
 * so years of never-actioned rows are never rewritten.
 */

// Only look this far back; older rows are history the job never rewrites.
const LOOKBACK_DAYS = 3
// A run that finds more than this is suspicious — mark this many, log the rest.
const MAX_PER_RUN = 300

const dayStr = (d) => new Date(d).toISOString().slice(0, 10)
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
// The shift-day a class belongs to: the after-midnight tail is the evening before's shift.
function shiftDayOf(session) {
  const [h] = String(session.scheduledStart || '').split(':').map(Number)
  const day = dayStr(session.date)
  return Number.isFinite(h) && h < SHIFT_WRAP_HOUR ? addDays(day, -1) : day
}

/**
 * The classes the job would mark now, with the reason for each. Read-only.
 * `ignoreEnabledAt` lets the preview show what it would do before it is on.
 */
export async function findAutoMissed({ now = Date.now(), settings, ignoreEnabledAt = false } = {}) {
  settings = settings || await LessonSettings.getSettings()
  const afterMs = (settings.missed?.autoMarkAfterMinutes ?? 180) * 60_000
  const enabledAt = settings.missed?.enabledAt ? new Date(settings.missed.enabledAt).getTime() : null
  const from = new Date(`${addDays(dayStr(now), -LOOKBACK_DAYS)}T00:00:00Z`)

  const sessions = await ClassSession.find({ status: 'scheduled', date: { $gte: from, $lte: new Date(now) } })
    .select('studentId tutorId date scheduledStart scheduledEnd status')
    .lean()
  const due = sessions.filter(s => {
    const end = sessionEndMs(s)
    if (end == null || now < end + afterMs) return false
    if (!ignoreEnabledAt && enabledAt && end < enabledAt) return false
    return true
  })
  if (!due.length) return []

  const [students, calls] = await Promise.all([
    Student.find({ _id: { $in: [...new Set(due.map(s => String(s.studentId)))] } })
      .select('name rollNo status leaveStartDate expectedResumeDate').lean(),
    ClassCall.find({ sessionId: { $in: due.map(s => s._id) } })
      .select('sessionId studentFirstJoinedAt tutorFirstJoinedAt').lean(),
  ])
  const studentById = new Map(students.map(s => [String(s._id), s]))
  const callBySession = new Map(calls.map(c => [String(c.sessionId), c]))

  return due
    .map(s => {
      const student = studentById.get(String(s.studentId))
      const call = callBySession.get(String(s._id))
      let reason = 'not_started'
      if (isAwayOn(student, shiftDayOf(s))) reason = 'student_leave'
      else if (call?.studentFirstJoinedAt && !call?.tutorFirstJoinedAt) reason = 'tutor_absent'
      return { session: s, reason, student }
    })
    .sort((a, b) => sessionEndMs(a.session) - sessionEndMs(b.session))
}

/** The Lesson settings preview: what the job would mark right now, and whether it is on. */
export async function previewAutoMissed({ now = Date.now() } = {}) {
  const settings = await LessonSettings.getSettings()
  const rows = await findAutoMissed({ now, settings, ignoreEnabledAt: !settings.missed?.jobEnabled })
  const tutors = await TutorProfile.find({ _id: { $in: [...new Set(rows.map(r => String(r.session.tutorId)))] } })
    .select('name tutorId').lean()
  const tutorById = new Map(tutors.map(t => [String(t._id), t]))
  const counts = { not_started: 0, tutor_absent: 0, student_leave: 0 }
  for (const r of rows) counts[r.reason] = (counts[r.reason] || 0) + 1
  return {
    enabled: Boolean(settings.missed?.jobEnabled),
    enabledAt: settings.missed?.enabledAt || null,
    autoMarkAfterMinutes: settings.missed?.autoMarkAfterMinutes ?? 180,
    lookbackDays: LOOKBACK_DAYS,
    total: rows.length,
    counts,
    classes: rows.slice(0, 200).map(({ session: s, reason, student }) => ({
      sessionId: s._id,
      date: s.date,
      scheduledStart: s.scheduledStart,
      scheduledEnd: s.scheduledEnd,
      reason,
      student: student ? { _id: student._id, name: student.name, rollNo: student.rollNo || '' } : null,
      tutor: tutorById.get(String(s.tutorId)) || null,
    })),
  }
}

let running = false

/** The job (every 10 min from index.js). Returns how many classes it marked. */
export async function runAutoMissed({ now = Date.now() } = {}) {
  if (running) return 0
  running = true
  try {
    const settings = await LessonSettings.getSettings()
    if (!settings.missed?.jobEnabled) return 0
    const rows = await findAutoMissed({ now, settings })
    if (!rows.length) return 0
    if (rows.length > MAX_PER_RUN) console.warn(`[auto-missed] ${rows.length} classes due — marking the first ${MAX_PER_RUN} this run`)

    const marked = []
    for (const r of rows.slice(0, MAX_PER_RUN)) {
      const done = await markMissed(r.session, {
        reason: r.reason, by: 'job', auto: true, onlyFrom: ['scheduled'], notify: false,
      })
      if (done) marked.push({ ...r, session: done })
    }
    if (!marked.length) return 0

    // One note per tutor for their own classes (never for leave), one for oversight.
    const byTutor = new Map()
    for (const r of marked) {
      if (r.reason === 'student_leave') continue
      const k = String(r.session.tutorId)
      if (!byTutor.has(k)) byTutor.set(k, [])
      byTutor.get(k).push(r)
    }
    for (const [tutorId, list] of byTutor) {
      const u = await User.findOne({ linkedTutorId: tutorId, status: 'active' }).select('_id').lean()
      if (!u) continue
      const one = list.length === 1
      // Say why: the student waited in the classroom and the tutor never came,
      // or nobody started the class.
      const absent = list.filter(r => r.reason === 'tutor_absent').length
      const why = one
        ? (absent ? 'the student came to the classroom but you did not join' : 'it was never started')
        : absent === list.length ? 'the student came to the classroom but you did not join'
          : absent ? `they were never started or you did not join (${absent} with the student waiting)` : 'they were never started'
      await createNotification({
        userId: u._id,
        type: 'session_missed',
        title: one ? 'Class marked missed' : `${list.length} classes marked missed`,
        body: one
          ? `Your class on ${classWhen(list[0].session)} was marked missed because ${why}. If it was held, log its lesson from Sessions.`
          : `${list.length} of your classes were marked missed because ${why}. If one was held, log its lesson from Sessions.`,
        payload: one ? { sessionId: list[0].session._id } : { count: list.length },
      })
    }
    const notLeave = marked.filter(r => r.reason !== 'student_leave').length
    if (notLeave) {
      await notifyRoles(settings.missed?.notifyRoles?.length ? settings.missed.notifyRoles : ['coordinator', 'qci', 'qcm'], {
        type: 'session_missed',
        title: 'Classes marked missed automatically',
        body: `${notLeave} class${notLeave > 1 ? 'es were' : ' was'} never started or completed and ${notLeave > 1 ? 'were' : 'was'} marked missed.`,
        payload: { count: notLeave },
      })
    }

    emitToLiveBoard('live_board_changed', { action: 'auto_missed', count: marked.length })
    console.log(`[auto-missed] marked ${marked.length} class(es) missed`)
    return marked.length
  } catch (err) {
    console.error('[auto-missed] error:', err.message)
    return 0
  } finally {
    running = false
  }
}
