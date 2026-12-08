import mongoose from 'mongoose'
import ClassSession from '../models/ClassSession.js'
import ClassSlot from '../models/ClassSlot.js'
import Assignment from '../models/Assignment.js'
import LessonEntry from '../models/LessonEntry.js'
import ReviseItem from '../models/ReviseItem.js'
import Student from '../models/Student.js'
import StudentLessonState from '../models/StudentLessonState.js'
import User from '../models/User.js'
import TutorProfile from '../models/TutorProfile.js'
import { createNotification } from '../controllers/portalNotificationController.js'
import { computeRisk, ATTENTION_THRESHOLD } from '../utils/lessonRisk.js'
import { isStudentFault } from '../utils/sessionMissed.js'
import { revisionDebtDays } from './hifzRevision.js'

/**
 * Needs attention (Phase 2, A6) — the DB side of utils/lessonRisk.js. The
 * score is cached in `StudentLessonState.risk`, recomputed when a lesson is
 * saved or a class is missed, and swept every few hours for anyone stale.
 * Crossing the threshold tells the student's current tutors once
 * (`needs_attention`); dropping back below re-arms it.
 */

export { ATTENTION_THRESHOLD }

const oid = (v) => new mongoose.Types.ObjectId(String(v))

/** The student's current tutors: open assignments plus active timetable slots. */
export async function tutorsOf(studentId) {
  const [a, s] = await Promise.all([
    Assignment.find({ studentId, endDate: null }).select('tutorId').lean(),
    ClassSlot.find({ studentId, active: true }).select('tutorId').lean(),
  ])
  return [...new Set([...a, ...s].map(x => String(x.tutorId)).filter(Boolean))]
}

/** The students a tutor teaches now (same rule, the other way round). */
export async function studentsOfTutor(tutorId) {
  const [a, s] = await Promise.all([
    Assignment.find({ tutorId, endDate: null }).select('studentId').lean(),
    ClassSlot.find({ tutorId, active: true }).select('studentId').lean(),
  ])
  return [...new Set([...a, ...s].map(x => String(x.studentId)).filter(Boolean))]
}

/**
 * Who a viewer may see in attention lists and reports: null = everyone
 * (staff with `student.read`), else the student ids of their own classes.
 */
export async function viewerStudentScope(req) {
  if (req.userPermissions?.has('student.read')) return null
  let tutorId = req.user?.linkedTutorId
  if (!tutorId && req.user?._id) tutorId = (await TutorProfile.findOne({ userId: req.user._id }).select('_id').lean())?._id
  if (!tutorId) return []
  return studentsOfTutor(tutorId)
}

/**
 * "Same portion again" = a lesson that read nothing new at all. Revising well
 * is not slipping: Hifz sabqi / manzil, revise items added back and revision
 * lessons never count, and a repeat beside a new portion doesn't either.
 */
function onlyRepeats(entry) {
  if (entry.kind === 'revision') return false
  const read = (entry.items || []).filter(it => ['quran', 'qaida'].includes(it.ref?.kind) && !['sabqi', 'manzil'].includes(it.portion) && !it.fromRevise)
  return read.length > 0 && read.every(it => it.repeat)
}

/** The inputs computeRisk needs, read from the student's lessons and classes. */
export async function riskInputs(studentId) {
  const sid = oid(studentId)
  const [entries, sessions, openRevise] = await Promise.all([
    LessonEntry.find({ studentId: sid, schemaVersion: 2 }).sort({ date: -1, createdAt: -1 }).limit(10)
      .select('kind quality items.ref.kind items.mistakes items.repeat items.portion items.fromRevise date').lean(),
    ClassSession.find({ studentId: sid, status: { $in: ['completed', 'missed'] } }).sort({ date: -1, scheduledStart: -1 }).limit(15)
      .select('status missedReason').lean(),
    ReviseItem.countDocuments({ studentId: sid, status: 'open' }),
  ])
  return {
    lessons: entries.reverse().map(e => ({
      mistakes: (e.items || []).reduce((n, it) => n + (it.mistakes?.length || 0), 0),
      quality: e.quality || '',
      repeat: onlyRepeats(e),
    })),
    classes: sessions
      .filter(s => s.status === 'completed' || isStudentFault(s.missedReason))
      .slice(0, 5)
      .reverse()
      .map(s => ({ missed: s.status === 'missed' })),
    openRevise,
    revisionDebtDays: await revisionDebtDays(studentId),
  }
}

/** Recompute and store one student's score; tell their tutors when it crosses the line. */
export async function refreshRisk(studentId, { notify = true } = {}) {
  if (!studentId) return null
  try {
    const risk = computeRisk(await riskInputs(studentId))
    const prev = await StudentLessonState.findOne({ studentId }).select('risk').lean()
    const wasAlerted = Boolean(prev?.risk?.alertedAt)
    const over = risk.score >= ATTENTION_THRESHOLD
    const $set = {
      'risk.score': risk.score,
      'risk.reason': risk.reason,
      'risk.tag': risk.tag,
      'risk.signals': risk.signals,
      'risk.computedAt': new Date(),
    }
    if (!over && wasAlerted) $set['risk.alertedAt'] = null
    await StudentLessonState.updateOne({ studentId }, { $set, $setOnInsert: { studentId } }, { upsert: true })

    if (over && !wasAlerted) {
      // Claim it, so two saves at once can't both send it. A silent run
      // (the first sweep) claims it too: those students are already on the list.
      const claim = await StudentLessonState.updateOne({ studentId, 'risk.alertedAt': null }, { $set: { 'risk.alertedAt': new Date() } })
      if (claim.modifiedCount && notify) {
        const student = await Student.findById(studentId).select('name rollNo status').lean()
        if (student && student.status !== 'left') {
          const tutorIds = await tutorsOf(studentId)
          const users = await User.find({ linkedTutorId: { $in: tutorIds }, status: 'active' }).select('_id').lean()
          for (const u of users) {
            await createNotification({
              userId: u._id,
              type: 'needs_attention',
              title: `${student.name} needs attention`,
              body: risk.reason,
              payload: { studentId: String(studentId), score: risk.score },
            })
          }
        }
      }
    }
    return risk
  } catch (err) {
    console.error('[risk]', err.message)
    return null
  }
}

/**
 * Students at or over the threshold, highest first, limited to `scope`
 * (null = everyone). Left students never appear.
 */
export async function attentionList(scope, { limit = 200, min = ATTENTION_THRESHOLD, withTutors = false } = {}) {
  if (Array.isArray(scope) && !scope.length) return []
  const q = { 'risk.score': { $gte: min } }
  if (Array.isArray(scope)) q.studentId = { $in: scope.map(oid) }
  const rows = await StudentLessonState.find(q).sort({ 'risk.score': -1 }).limit(limit * 2)
    .select('studentId risk missedStreak').lean()
  const students = await Student.find({ _id: { $in: rows.map(r => r.studentId) }, status: { $ne: 'left' } })
    .select('name rollNo status').lean()
  const byId = new Map(students.map(s => [String(s._id), s]))
  const kept = rows.filter(r => byId.has(String(r.studentId))).slice(0, limit)
  const tutorsBy = withTutors ? await tutorsForStudents(kept.map(r => r.studentId)) : null
  return kept
    .map(r => ({
      student: byId.get(String(r.studentId)),
      score: r.risk.score,
      reason: r.risk.reason,
      tag: r.risk.tag,
      signals: r.risk.signals || [],
      computedAt: r.risk.computedAt,
      missedStreak: r.missedStreak?.count || 0,
      ...(tutorsBy ? {
        tutors: tutorsBy.get(String(r.studentId)) || [],
        lastNudge: r.risk.lastNudge?.at ? { at: r.risk.lastNudge.at, byName: r.risk.lastNudge.byName || '' } : null,
      } : {}),
    }))
}

/**
 * Each student's current tutors (same rule as tutorsOf), named, and whether
 * the tutor has a portal login a nudge could reach. One query per model.
 */
async function tutorsForStudents(studentIds) {
  const ids = studentIds.map(oid)
  const [a, s] = await Promise.all([
    Assignment.find({ studentId: { $in: ids }, endDate: null }).select('studentId tutorId').lean(),
    ClassSlot.find({ studentId: { $in: ids }, active: true }).select('studentId tutorId').lean(),
  ])
  const pairs = new Map()
  for (const x of [...a, ...s]) {
    if (!x.tutorId) continue
    const k = String(x.studentId)
    if (!pairs.has(k)) pairs.set(k, new Set())
    pairs.get(k).add(String(x.tutorId))
  }
  const tutorIds = [...new Set([...pairs.values()].flatMap(set => [...set]))]
  const [profiles, users] = await Promise.all([
    TutorProfile.find({ _id: { $in: tutorIds } }).select('name tutorId').lean(),
    User.find({ linkedTutorId: { $in: tutorIds }, status: 'active' }).select('linkedTutorId').lean(),
  ])
  const withLogin = new Set(users.map(u => String(u.linkedTutorId)))
  const prof = new Map(profiles.map(p => [String(p._id), p]))
  const out = new Map()
  for (const [sid, set] of pairs) {
    out.set(sid, [...set].filter(t => prof.has(t)).map(t => ({
      _id: t, name: prof.get(t).name, code: prof.get(t).tutorId || '', hasLogin: withLogin.has(t),
    })))
  }
  return out
}

/**
 * "Notify tutor" (Phase 2 A6): the office asks the student's current tutors
 * to look at them. Each tutor's login gets an `attention_nudge` notification,
 * which also opens a pop-up on their screen. Returns who was told.
 */
export async function nudgeTutors(studentId, by, { note = '' } = {}) {
  const student = await Student.findById(studentId).select('name rollNo status').lean()
  if (!student || student.status === 'left') return { error: 'not_found' }
  const state = await StudentLessonState.findOne({ studentId }).select('risk').lean()
  const tutorIds = await tutorsOf(studentId)
  const [users, profiles] = await Promise.all([
    User.find({ linkedTutorId: { $in: tutorIds }, status: 'active' }).select('_id linkedTutorId').lean(),
    TutorProfile.find({ _id: { $in: tutorIds } }).select('name').lean(),
  ])
  if (!users.length) return { error: tutorIds.length ? 'no_login' : 'no_tutor' }
  const reason = state?.risk?.reason || ''
  const signals = state?.risk?.signals || []
  const byName = by?.displayName || by?.name || by?.email || 'The office'
  const cleanNote = String(note || '').trim().slice(0, 300)
  for (const u of users) {
    await createNotification({
      userId: u._id,
      type: 'attention_nudge',
      title: `Please look at ${student.name}'s lessons`,
      body: [reason, cleanNote].filter(Boolean).join(' · ') || 'The office asked you to look at this student.',
      payload: { studentId: String(studentId), studentName: student.name, rollNo: student.rollNo || '', reason, signals, note: cleanNote, byName, score: state?.risk?.score ?? null },
    })
  }
  const at = new Date()
  await StudentLessonState.updateOne({ studentId }, {
    $set: { 'risk.lastNudge': { at, by: by?._id, byName } },
    $setOnInsert: { studentId },
  }, { upsert: true })
  const told = new Set(users.map(u => String(u.linkedTutorId)))
  return { sent: users.length, tutors: profiles.filter(p => told.has(String(p._id))).map(p => p.name), at }
}

let sweeping = false

/**
 * Recompute anyone not scored in the last 20 hours (active and on-leave
 * students), a batch at a time. Runs every few hours from index.js; the first
 * run scores everyone without telling tutors, so switching it on never floods them.
 */
export async function runRiskSweep({ batch = 300 } = {}) {
  if (sweeping) return 0
  sweeping = true
  try {
    const stale = new Date(Date.now() - 20 * 3600_000)
    const scored = await StudentLessonState.find({ 'risk.computedAt': { $gte: stale } }).select('studentId').lean()
    const fresh = new Set(scored.map(s => String(s.studentId)))
    const scoredBefore = new Set((await StudentLessonState.find({ 'risk.computedAt': { $exists: true } }).select('studentId').lean()).map(s => String(s.studentId)))
    const students = await Student.find({ status: { $in: ['active', 'leave'] } }).select('_id').lean()
    const due = students.filter(s => !fresh.has(String(s._id))).slice(0, batch)
    for (const s of due) await refreshRisk(s._id, { notify: scoredBefore.has(String(s._id)) })
    return due.length
  } catch (err) {
    console.error('[risk-sweep]', err.message)
    return 0
  } finally {
    sweeping = false
  }
}
