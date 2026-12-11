import mongoose from 'mongoose'
import ClassSession from '../models/ClassSession.js'
import LessonEntry from '../models/LessonEntry.js'
import ReviseItem from '../models/ReviseItem.js'
import Student from '../models/Student.js'
import StudentLessonState from '../models/StudentLessonState.js'
import TutorProfile from '../models/TutorProfile.js'
import { STUDENT_MISSED_EXPR, EXCUSED_MISSED_EXPR } from '../utils/sessionMissed.js'
import { ATTENTION_THRESHOLD } from '../utils/lessonRisk.js'

/**
 * Reports tabs (Phase 2, A6): weak students and most absences over a range.
 * `scope` = null for everyone, else the student ids the viewer teaches.
 * `filter` is a date filter from services/lessonSummary.js#parseRange.
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v))
const scoped = (scope) => (Array.isArray(scope) ? { studentId: { $in: scope.map(oid) } } : {})

async function studentsById(ids) {
  const rows = await Student.find({ _id: { $in: ids } }).select('name rollNo status').lean()
  return new Map(rows.map(s => [String(s._id), s]))
}
async function tutorNames(ids) {
  const rows = await TutorProfile.find({ _id: { $in: ids.filter(Boolean) } }).select('name tutorId').lean()
  return new Map(rows.map(t => [String(t._id), t.name]))
}

/**
 * Weak students: rated Not good, many marks, words still to practise, or a
 * needs-attention score — worst first. Only structured (v2) lessons are
 * rated, so older lessons don't appear here.
 */
export async function weakStudentsReport(scope, { filter } = {}) {
  if (Array.isArray(scope) && !scope.length) return { threshold: ATTENTION_THRESHOLD, records: [] }
  const match = { schemaVersion: 2, ...scoped(scope), ...(filter ? { date: filter } : {}) }
  const [lessons, revise, states] = await Promise.all([
    LessonEntry.aggregate([
      { $match: match },
      { $sort: { date: 1 } },
      {
        $project: {
          studentId: 1, tutorId: 1, quality: 1,
          mistakes: { $sum: { $map: { input: { $ifNull: ['$items', []] }, as: 'i', in: { $size: { $ifNull: ['$$i.mistakes', []] } } } } },
        },
      },
      {
        $group: {
          _id: '$studentId',
          lessons: { $sum: 1 },
          notGood: { $sum: { $cond: [{ $in: ['$quality', ['not_good', 'not_learnt']] }, 1, 0] } },
          normal: { $sum: { $cond: [{ $eq: ['$quality', 'normal'] }, 1, 0] } },
          goodOrBetter: { $sum: { $cond: [{ $in: ['$quality', ['good', 'excellent', 'superb']] }, 1, 0] } },
          mistakes: { $sum: '$mistakes' },
          lastTutorId: { $last: '$tutorId' },
        },
      },
    ]),
    ReviseItem.aggregate([
      { $match: { status: 'open', ...scoped(scope) } },
      { $group: { _id: '$studentId', open: { $sum: 1 } } },
    ]),
    StudentLessonState.find({ ...scoped(scope), 'risk.score': { $gte: ATTENTION_THRESHOLD } }).select('studentId risk').lean(),
  ])

  const rows = new Map()
  const row = (id) => {
    const k = String(id)
    if (!rows.has(k)) rows.set(k, { studentId: k, lessons: 0, notGood: 0, normal: 0, goodOrBetter: 0, mistakes: 0, openRevise: 0, risk: null, lastTutorId: null })
    return rows.get(k)
  }
  for (const l of lessons) Object.assign(row(l._id), { lessons: l.lessons, notGood: l.notGood, normal: l.normal, goodOrBetter: l.goodOrBetter, mistakes: l.mistakes, lastTutorId: l.lastTutorId })
  for (const r of revise) row(r._id).openRevise = r.open
  for (const s of states) row(s.studentId).risk = { score: s.risk.score, reason: s.risk.reason, tag: s.risk.tag }

  const candidates = [...rows.values()].filter(r => r.notGood > 0 || r.openRevise >= 3 || (r.risk?.score ?? 0) >= ATTENTION_THRESHOLD)
  const [students, tutors] = await Promise.all([
    studentsById(candidates.map(r => r.studentId)),
    tutorNames(candidates.map(r => r.lastTutorId)),
  ])
  const records = candidates
    .filter(r => students.has(r.studentId) && students.get(r.studentId).status !== 'left')
    .map(r => ({
      ...r,
      student: students.get(r.studentId),
      tutorName: tutors.get(String(r.lastTutorId)) || '',
      mistakesPerLesson: r.lessons ? Math.round((r.mistakes / r.lessons) * 10) / 10 : null,
    }))
    .sort((a, b) => (b.risk?.score ?? 0) - (a.risk?.score ?? 0) || b.notGood - a.notGood || b.mistakes - a.mistakes)
  return { threshold: ATTENTION_THRESHOLD, records }
}

/**
 * Most absences: the student's own misses (never a class the tutor missed,
 * nobody started, or during leave — those are shown as `excused`), most first.
 */
export async function absencesReport(scope, { filter } = {}) {
  if (Array.isArray(scope) && !scope.length) return { records: [] }
  const match = { status: { $in: ['completed', 'missed'] }, ...scoped(scope), ...(filter ? { date: filter } : {}) }
  const groups = await ClassSession.aggregate([
    { $match: match },
    { $sort: { date: 1 } },
    {
      $group: {
        _id: '$studentId',
        held: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        missed: { $sum: { $cond: [STUDENT_MISSED_EXPR, 1, 0] } },
        excused: { $sum: { $cond: [EXCUSED_MISSED_EXPR, 1, 0] } },
        late: { $sum: { $cond: [{ $eq: ['$attendance', 'late'] }, 1, 0] } },
        lastMissed: { $max: { $cond: [STUDENT_MISSED_EXPR, '$date', null] } },
        lastTutorId: { $last: '$tutorId' },
      },
    },
    { $match: { missed: { $gt: 0 } } },
  ])
  const ids = groups.map(g => g._id)
  const [students, tutors, states] = await Promise.all([
    studentsById(ids),
    tutorNames(groups.map(g => g.lastTutorId)),
    StudentLessonState.find({ studentId: { $in: ids } }).select('studentId missedStreak').lean(),
  ])
  const streak = new Map(states.map(s => [String(s.studentId), s.missedStreak?.count || 0]))
  const records = groups
    .filter(g => students.has(String(g._id)) && students.get(String(g._id)).status !== 'left')
    .map(g => ({
      studentId: String(g._id),
      student: students.get(String(g._id)),
      tutorName: tutors.get(String(g.lastTutorId)) || '',
      held: g.held,
      missed: g.missed,
      excused: g.excused,
      late: g.late,
      lastMissed: g.lastMissed,
      inARow: streak.get(String(g._id)) || 0,
      attendanceRate: g.held + g.missed ? Math.round((g.held / (g.held + g.missed)) * 100) : null,
    }))
    .sort((a, b) => b.missed - a.missed || (a.attendanceRate ?? 100) - (b.attendanceRate ?? 100))
  return { records }
}
