import ClassSession from '../models/ClassSession.js'
import Student from '../models/Student.js'
import User from '../models/User.js'
import StudentLessonState from '../models/StudentLessonState.js'
import LessonSettings from '../models/LessonSettings.js'
import { createNotification, notifyRoles } from '../controllers/portalNotificationController.js'

/**
 * Missed classes (Phase 2, A8) — the one place a class becomes `missed`.
 * Used by the tutor's Mark missed, the video classroom (student never joined)
 * and the auto-missed job. It records WHY (`missedReason`) and WHO
 * (`missedBy`), sends `session_missed`, and keeps the student's
 * "missed N in a row" streak (`StudentLessonState.missedStreak`).
 *
 * Only `student_absent` is the student's own absence. A class the tutor
 * missed, one nobody started, or one during the student's leave never counts
 * against the student — not in attendance figures and not in the streak.
 * Rows from before the field have no reason: they were the tutor's "student
 * no-show" button, so they count as the student's absence.
 */

export const MISSED_REASONS = ['student_absent', 'tutor_absent', 'not_started', 'student_leave']
export const NOT_STUDENT_FAULT = ['tutor_absent', 'not_started', 'student_leave']

export const isStudentFault = (reason) => !NOT_STUDENT_FAULT.includes(reason || '')

/** Mongo expression: this class was missed and it was the student's absence. */
export const STUDENT_MISSED_EXPR = {
  $and: [
    { $eq: ['$status', 'missed'] },
    { $not: [{ $in: [{ $ifNull: ['$missedReason', ''] }, NOT_STUDENT_FAULT] }] },
  ],
}

/** Mongo expression: missed, but not the student's doing (tutor away, never started, on leave). */
export const EXCUSED_MISSED_EXPR = {
  $and: [
    { $eq: ['$status', 'missed'] },
    { $in: [{ $ifNull: ['$missedReason', ''] }, NOT_STUDENT_FAULT] },
  ],
}

/** "3 Dec, 20:30" — `date` is the PKT calendar day stored at UTC midnight. */
export function classWhen(session) {
  const day = session?.date
    ? new Date(session.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    : 'recently'
  return session?.scheduledStart ? `${day}, ${session.scheduledStart}` : day
}

async function tutorUserId(tutorId) {
  if (!tutorId) return null
  const u = await User.findOne({ linkedTutorId: tutorId, status: 'active' }).select('_id').lean()
  if (u) return u._id
  const { default: TutorProfile } = await import('../models/TutorProfile.js')
  const t = await TutorProfile.findById(tutorId).select('userId').lean()
  return t?.userId || null
}

function defaultMessages(session, reason) {
  const when = classWhen(session)
  switch (reason) {
    case 'tutor_absent':
      return {
        tutor: { title: 'Class marked missed', body: `Your class on ${when} was marked missed because the tutor was not there.` },
        student: { title: 'Class did not take place', body: `Your class on ${when} did not take place because your tutor was not available.` },
      }
    case 'not_started':
      return {
        tutor: { title: 'Class never started', body: `Your class on ${when} was never started, so it was marked missed. If it was held, log its lesson from Sessions.` },
      }
    case 'student_leave':
      return {}
    default:
      return {
        tutor: { title: 'Class Marked Missed', body: `A class session on ${when} was marked as missed (student no-show).` },
        student: { title: 'Missed Class', body: `You missed your class on ${when}. Please contact your tutor to reschedule.` },
      }
  }
}

/**
 * Mark one class missed. Atomic: with `onlyFrom` the class must still be in
 * one of those statuses (so a job never overwrites a class the tutor completed
 * a moment earlier). Returns the updated class, or null when it had moved on.
 *
 * @param {object} session      the class (a document or a plain object with _id)
 * @param {object} opts
 * @param {string} opts.reason  one of MISSED_REASONS (default student_absent)
 * @param {string} opts.by      tutor | classroom | job | oversight
 * @param {boolean} [opts.auto] marked by a job / the classroom, not a person
 * @param {string} [opts.notes] replaces the class notes when given
 * @param {string[]} [opts.onlyFrom] statuses the class must still be in
 * @param {boolean|object} [opts.notify=true] false = no notifications; an
 *        object `{ tutor: {title, body}, student: {title, body} }` overrides the wording
 */
export async function markMissed(session, { reason = 'student_absent', by, auto = false, notes, onlyFrom, notify = true } = {}) {
  if (!MISSED_REASONS.includes(reason)) reason = 'student_absent'
  const $set = {
    status: 'missed',
    // A no-show is the student's; the others leave attendance blank.
    attendance: isStudentFault(reason) ? 'no_show' : '',
    missedBy: by,
    missedReason: reason,
  }
  const $unset = {}
  if (auto) $set.autoMissed = true
  else $unset.autoMissed = 1
  if (notes !== undefined) $set.notes = notes
  const filter = { _id: session._id }
  if (onlyFrom?.length) filter.status = { $in: onlyFrom }
  const update = { $set }
  if (Object.keys($unset).length) update.$unset = $unset
  // The class as it was, so a re-labelled one (student absent → tutor absent,
  // or a held class now missed) moves the streak and the risk back too.
  const before = await ClassSession.findOneAndUpdate(filter, update, { new: false }).lean()
  if (!before) return null
  const updated = await ClassSession.findById(before._id)
  if (!updated) return null

  if (notify) {
    const msgs = { ...defaultMessages(updated, reason), ...(typeof notify === 'object' ? notify : {}) }
    const payload = { sessionId: updated._id }
    if (msgs.tutor) {
      const tu = await tutorUserId(updated.tutorId)
      if (tu) await createNotification({ userId: tu, type: 'session_missed', ...msgs.tutor, payload })
    }
    if (msgs.student) {
      const st = await Student.findById(updated.studentId).select('userId').lean()
      if (st?.userId) await createNotification({ userId: st.userId, type: 'session_missed', ...msgs.student, payload })
    }
  }

  if (isStudentFault(reason) || ['missed', 'completed'].includes(before.status)) {
    await refreshMissedStreak(updated.studentId)
    // Needs attention counts absences (loaded lazily: the risk service imports this file).
    const { refreshRisk } = await import('../services/studentRisk.js')
    await refreshRisk(updated.studentId)
  }
  return updated
}

/** Fields to clear when a missed class is held after all, reset or re-labelled. */
export const CLEAR_MISSED = { missedBy: undefined, missedReason: undefined, autoMissed: undefined }

/**
 * Work the student's streak out again from their classes (newest first): the
 * student's own absences in a row, up to the last class that was held. Classes
 * missed for other reasons are skipped — they neither add to nor end a streak.
 * At the threshold the coordinator, QC and the tutor hear about it once per
 * streak; a held class resets it. Safe to call after any change.
 */
export async function refreshMissedStreak(studentId) {
  if (!studentId) return null
  try {
    const settings = await LessonSettings.getSettings()
    const threshold = settings.missed?.streakThreshold ?? 3
    const rows = await ClassSession.find({ studentId, status: { $in: ['completed', 'missed'] } })
      .sort({ date: -1, scheduledStart: -1 })
      .limit(threshold + 40)
      .select('status missedReason date scheduledStart tutorId')
      .lean()

    let count = 0
    let startedAt = null
    let lastTutorId = null
    for (const s of rows) {
      if (s.status === 'completed') break
      if (!isStudentFault(s.missedReason)) continue
      count++
      startedAt = s.date
      if (!lastTutorId) lastTutorId = s.tutorId
    }

    if (count === 0) {
      // Only touch a state that has a streak to clear — no new rows for this.
      await StudentLessonState.updateOne(
        { studentId, 'missedStreak.count': { $gt: 0 } },
        { $set: { 'missedStreak.count': 0, 'missedStreak.startedAt': null, 'missedStreak.alertedAt': null } },
      )
      return { count: 0 }
    }

    await StudentLessonState.updateOne(
      { studentId },
      { $set: { 'missedStreak.count': count, 'missedStreak.startedAt': startedAt } },
      { upsert: true },
    )
    if (count < threshold) return { count }

    // Claim the alert, so two saves at once can't both send it.
    const claim = await StudentLessonState.updateOne(
      { studentId, 'missedStreak.alertedAt': null },
      { $set: { 'missedStreak.alertedAt': new Date() } },
    )
    if (!claim.modifiedCount) return { count, alerted: false }

    const student = await Student.findById(studentId).select('name rollNo').lean()
    const who = student ? `${student.name}${student.rollNo ? ` (${student.rollNo})` : ''}` : 'A student'
    const note = {
      type: 'missed_streak',
      title: `Missed ${count} classes in a row`,
      body: `${who} has missed ${count} classes in a row. Please get in touch with the family.`,
      payload: { studentId: String(studentId), count },
    }
    await notifyRoles(settings.missed?.notifyRoles?.length ? settings.missed.notifyRoles : ['coordinator', 'qci', 'qcm'], note)
    // Tutors don't contact families themselves; the office does.
    const tu = await tutorUserId(lastTutorId)
    if (tu) await createNotification({ userId: tu, ...note, body: `${who} has missed ${count} classes in a row. The office has been told and will contact the family.` })
    return { count, alerted: true }
  } catch (err) {
    console.error('[missed-streak]', err.message)
    return null
  }
}
