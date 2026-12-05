import TestDayPlan from '../models/TestDayPlan.js'
import ClassSlot from '../models/ClassSlot.js'
import ClassSession from '../models/ClassSession.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import LeaveRequest from '../models/LeaveRequest.js'
import Assessment from '../models/Assessment.js'
import LessonSettings from '../models/LessonSettings.js'
import { createNotification } from '../controllers/portalNotificationController.js'
import { isAwayOn, currentShiftDate } from '../controllers/portalScheduleController.js'
import { loadState, tutorInRollout } from './classroom.js'
import {
  lastWorkingDay, weekdayOf, addDays, endTime, rangeOf, shiftMinutes, assignTesters, clashFor, shiftDayOfSession, offDayReason,
} from '../utils/testDay.js'

/**
 * Monthly test day (Phase 2 D3). Rules in utils/testDay.js; this file reads
 * and writes the plan. A plan is built from the test day's weekday slots
 * (sessions only exist on the day itself), one row per student — their first
 * class that day.
 */

export class TestDayError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status }
}

// A test counts as done when the student has an exam this close to the date.
export const DONE_WITHIN_DAYS = 2

export async function testDateFor(year, month) {
  return lastWorkingDay(year, month, await testDayHolidays())
}

/** The academy's extra holidays (Lesson settings); Sundays are always off. */
export async function testDayHolidays() {
  const s = await LessonSettings.getSettings()
  return s.testDay?.holidays || []
}

const OFF_DAY_TEXT = {
  bad_date: 'That date does not exist — pick another day',
  sunday: 'That day is a Sunday, the weekly holiday — pick a working day',
  holiday: 'That day is a holiday in Lesson settings — pick a working day',
}

const ids = (list) => [...new Set(list.map(String))]

/** The day's classes and the tutors who could test, with when they teach. */
async function dayPicture(date) {
  const slots = await ClassSlot.find({ dayOfWeek: weekdayOf(date), active: true })
    .select('studentId tutorId startTime durationMinutes').lean()
  const students = await Student.find({ _id: { $in: ids(slots.map(s => s.studentId)) } })
    .select('status leaveStartDate expectedResumeDate').lean()
  const studying = new Set(students.filter(st => st.status === 'active' && !isAwayOn(st, date)).map(st => String(st._id)))
  const held = slots.filter(s => studying.has(String(s.studentId)))

  // Tutors on approved leave that day don't test.
  const leave = await LeaveRequest.find({
    status: 'approved', subjectType: { $ne: 'staff' },
    startDate: { $lte: new Date(`${date}T23:59:59.999Z`) }, endDate: { $gte: new Date(`${date}T00:00:00Z`) },
  }).select('tutorId').lean()
  const away = new Set(leave.map(l => String(l.tutorId)))

  // Who can test: active tutors working this shift (a class of their own that day).
  const working = ids(held.map(s => s.tutorId)).filter(id => !away.has(id))
  const active = await TutorProfile.find({ _id: { $in: working }, status: 'active' }).select('_id').lean()
  const busy = new Map(active.map(t => [String(t._id), []]))
  for (const s of held) {
    const span = rangeOf(s.startTime, endTime(s.startTime, s.durationMinutes))
    if (span && busy.has(String(s.tutorId))) busy.get(String(s.tutorId)).push(span)
  }
  return { held, busy, away }
}

/** One row per student: their first class of the day. */
function rowsFrom(held) {
  const first = new Map()
  for (const s of held) {
    const key = String(s.studentId)
    const cur = first.get(key)
    if (!cur || shiftMinutes(s.startTime) < shiftMinutes(cur.startTime)) first.set(key, s)
  }
  return [...first.values()].map(s => ({
    studentId: s.studentId, slotId: s._id, start: s.startTime, end: endTime(s.startTime, s.durationMinutes),
    regularTutorId: s.tutorId,
  }))
}

/**
 * Build (or rebuild) the month's draft. Rows picked by hand stay as they were
 * when their student still has a class that day; everything else is drawn
 * again.
 */
export async function shuffle({ year, month, date, userId }) {
  let plan = await TestDayPlan.findOne({ year, month })
  if (plan?.status === 'published') throw new TestDayError('published', 'This test day is published. Take it back to a draft first.', 409)
  const day = date || plan?.date || await testDateFor(year, month)
  if (!day) throw new TestDayError('no_day', 'No working day left in this month')
  if (!day.startsWith(`${year}-${String(month).padStart(2, '0')}-`)) throw new TestDayError('bad_date', 'The test day must be in this month')
  const off = offDayReason(day, await testDayHolidays())
  if (off) throw new TestDayError(off === 'bad_date' ? 'bad_date' : 'off_day', OFF_DAY_TEXT[off])

  const { held, busy } = await dayPicture(day)
  const kept = new Map()
  if (plan && plan.date === day) for (const r of plan.rows) if (r.manual && r.testTutorId) kept.set(String(r.studentId), String(r.testTutorId))

  const rows = rowsFrom(held).map(r => ({ ...r, key: String(r.studentId), manual: kept.has(String(r.studentId)), testTutorId: kept.get(String(r.studentId)) }))
  const picks = assignTesters(rows, [...busy].map(([id, b]) => ({ id, busy: b })))
  const out = rows.map(({ key, ...r }) => ({ ...r, testTutorId: picks.get(key) || undefined }))

  if (!plan) plan = new TestDayPlan({ year, month, createdBy: userId })
  plan.date = day
  plan.rows = out
  plan.shuffledAt = new Date()
  plan.updatedBy = userId
  await plan.save()
  return plan
}

/** Everyone who could test this row, each with why they can't (or ''). */
export async function optionsFor(plan, rowId) {
  const row = plan.rows.id(rowId)
  if (!row) throw new TestDayError('not_found', 'Row not found', 404)
  const { busy, away } = await dayPicture(plan.date)
  const tests = testsByTutor(plan, rowId)
  const tutors = await TutorProfile.find({ status: 'active' }).select('name tutorId').sort({ name: 1 }).lean()
  return tutors.map(t => {
    const id = String(t._id)
    const clash = clashFor(row, id, { busy: busy.get(id) || [], tests: tests.get(id) || [], onLeave: away.has(id) })
    return { _id: id, name: t.name, tutorId: t.tutorId, working: busy.has(id), tests: (tests.get(id) || []).length, clash }
  }).sort((a, b) => Number(Boolean(a.clash)) - Number(Boolean(b.clash)) || Number(b.working) - Number(a.working) || a.tests - b.tests || a.name.localeCompare(b.name))
}

function testsByTutor(plan, exceptRowId) {
  const m = new Map()
  for (const r of plan.rows) {
    if (!r.testTutorId || String(r._id) === String(exceptRowId)) continue
    const id = String(r.testTutorId)
    if (!m.has(id)) m.set(id, [])
    m.get(id).push(rangeOf(r.start, r.end))
  }
  return m
}

/** Hand-pick (or clear) one row's test tutor. */
export async function setTester(plan, rowId, testTutorId, userId) {
  const row = plan.rows.id(rowId)
  if (!row) throw new TestDayError('not_found', 'Row not found', 404)
  const before = row.testTutorId ? String(row.testTutorId) : ''
  if (!testTutorId) {
    row.testTutorId = undefined
    row.manual = true
  } else {
    const tutor = await TutorProfile.findOne({ _id: testTutorId, status: 'active' }).select('_id').lean()
    if (!tutor) throw new TestDayError('bad_tutor', 'Choose an active tutor')
    const { busy, away } = await dayPicture(plan.date)
    const clash = clashFor(row, testTutorId, { busy: busy.get(String(testTutorId)) || [], tests: testsByTutor(plan, rowId).get(String(testTutorId)) || [], onLeave: away.has(String(testTutorId)) })
    const why = { own_tutor: 'That is the student\'s own tutor', on_leave: 'That tutor is on leave that day', teaching: 'That tutor teaches a class of their own then', testing: 'That tutor is testing someone else then' }
    if (clash) throw new TestDayError(clash, why[clash], clash === 'own_tutor' ? 400 : 409)
    row.testTutorId = testTutorId
    row.manual = true
  }
  plan.updatedBy = userId
  await plan.save()
  // Already published: the class is (un)flagged, and the new test tutor, the
  // one taken off and the class tutor all hear about it now.
  const after = row.testTutorId ? String(row.testTutorId) : ''
  if (plan.status === 'published' && after !== before) {
    if (!before || !after) await markSessions(plan, Boolean(after), [row])
    if (after) await notifyTesters(plan, [after], [row])
    await notifyRowChange(plan, row, before, after)
  }
  return plan
}

/** A published row changed: tell the test tutor taken off it and the class tutor. */
async function notifyRowChange(plan, row, before, after) {
  const n = await names(plan, [before, after])
  const student = n.student.get(String(row.studentId)) || 'a student'
  const when = `${ampm(row.start)} on ${dayLabel(plan.date)}`
  const title = `Test day changed · ${dayLabel(plan.date)}`
  const payload = { planId: String(plan._id), date: plan.date, link: LINK }
  const old = before && n.tutor.get(before)
  if (old?.userId) {
    await createNotification({ userId: old.userId, type: 'test_day_assigned', title, body: `You no longer test ${student} at ${when}.`, payload })
  }
  const regular = n.tutor.get(String(row.regularTutorId))
  if (regular?.userId) {
    const body = after
      ? `${n.tutor.get(after)?.name || 'Another tutor'} now joins your class with ${student} at ${when} to take the monthly test. Teach as usual and let them in.`
      : `Nobody joins your class with ${student} at ${when} for the monthly test now. Teach as usual.`
    await createNotification({ userId: regular.userId, type: 'test_day_assigned', title, body, payload })
  }
}

// ── Publishing ─────────────────────────────────────────────────────────────

const ampm = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number)
  return `${((h + 11) % 12) + 1}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}
const dayLabel = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
const LINK = '/portal/assessments?tab=test-day'

/** The day's sessions (both calendar days a shift touches) for these students. */
function sessionsFilter(plan, studentIds) {
  return {
    studentId: { $in: studentIds },
    date: { $gte: new Date(`${plan.date}T00:00:00Z`), $lte: new Date(`${addDays(plan.date, 1)}T23:59:59.999Z`) },
  }
}

/**
 * The sessions of these rows on the test day: the row's own class (its slot;
 * a hand-made session with no slot is matched on its start time), never the
 * student's other classes that day.
 */
function rowSessions(plan, rows, sessions) {
  const want = new Map(rows.map(r => [String(r.studentId), r]))
  return sessions.filter(s => {
    if (shiftDayOfSession(new Date(s.date).toISOString().slice(0, 10), s.scheduledStart) !== plan.date) return false
    const r = want.get(String(s.studentId))
    if (!r) return false
    return s.slotId ? String(s.slotId) === String(r.slotId) : s.scheduledStart === r.start
  })
}

/** Flag (or unflag) the classes of the rows that have a test tutor. */
async function markSessions(plan, on, rows = plan.rows.filter(r => r.testTutorId)) {
  const studentIds = rows.map(r => r.studentId)
  if (!studentIds.length) return 0
  const sessions = await ClassSession.find(sessionsFilter(plan, studentIds)).select('studentId slotId date scheduledStart').lean()
  const mine = rowSessions(plan, rows, sessions).map(s => s._id)
  if (!mine.length) return 0
  const res = await ClassSession.updateMany({ _id: { $in: mine } }, on ? { $set: { testDay: true } } : { $unset: { testDay: 1 } })
  return res.modifiedCount || 0
}

async function names(plan, extraTutorIds = []) {
  const tutors = await TutorProfile.find({ _id: { $in: ids([...plan.rows.flatMap(r => [r.regularTutorId, r.testTutorId]), ...extraTutorIds].filter(Boolean)) } }).select('name userId').lean()
  const students = await Student.find({ _id: { $in: plan.rows.map(r => r.studentId) } }).select('name').lean()
  return { tutor: new Map(tutors.map(t => [String(t._id), t])), student: new Map(students.map(s => [String(s._id), s.name])) }
}

async function notifyTesters(plan, testerIds, rows = plan.rows) {
  const n = await names(plan)
  for (const id of testerIds) {
    const t = n.tutor.get(id)
    if (!t?.userId) continue
    const theirs = rows.filter(r => String(r.testTutorId) === id).sort((a, b) => rangeOf(a.start, a.end)[0] - rangeOf(b.start, b.end)[0])
    if (!theirs.length) continue
    const list = theirs.slice(0, 6).map(r => `${ampm(r.start)} ${n.student.get(String(r.studentId)) || 'a student'}`).join(', ')
    await createNotification({
      userId: t.userId, type: 'test_day_assigned',
      title: `Monthly test day · ${dayLabel(plan.date)}`,
      body: `You test ${theirs.length} student${theirs.length === 1 ? '' : 's'} in their own class: ${list}${theirs.length > 6 ? '…' : ''}. Open the list for how to join.`,
      payload: { planId: String(plan._id), date: plan.date, link: LINK },
    })
  }
}

async function notifyRegulars(plan) {
  const n = await names(plan)
  const byTutor = new Map()
  for (const r of plan.rows) {
    if (!r.testTutorId) continue
    const id = String(r.regularTutorId)
    if (!byTutor.has(id)) byTutor.set(id, [])
    byTutor.get(id).push(r)
  }
  for (const [id, rows] of byTutor) {
    const t = n.tutor.get(id)
    if (!t?.userId) continue
    const list = rows.slice(0, 4).map(r => `${n.tutor.get(String(r.testTutorId))?.name || 'a tutor'} at ${ampm(r.start)} (${n.student.get(String(r.studentId)) || 'student'})`).join(', ')
    await createNotification({
      userId: t.userId, type: 'test_day_assigned',
      title: `Monthly test day · ${dayLabel(plan.date)}`,
      body: `A test teacher joins ${rows.length === 1 ? 'one of your classes' : `${rows.length} of your classes`} to take the monthly test: ${list}${rows.length > 4 ? '…' : ''}. Teach as usual and let them in.`,
      payload: { planId: String(plan._id), date: plan.date, link: LINK },
    })
  }
}

export async function publish(plan, userId) {
  if (plan.status === 'published') throw new TestDayError('published', 'Already published', 409)
  if (!plan.rows.some(r => r.testTutorId)) throw new TestDayError('empty', 'Give at least one student a test tutor first')
  if (plan.date < currentShiftDate()) throw new TestDayError('past', 'This test day has already gone')
  plan.status = 'published'
  plan.publishedAt = new Date()
  plan.publishedBy = userId
  plan.updatedBy = userId
  await plan.save()
  await markSessions(plan, true)
  await notifyTesters(plan, ids(plan.rows.filter(r => r.testTutorId).map(r => r.testTutorId)))
  await notifyRegulars(plan)
  return plan
}

export async function unpublish(plan, userId) {
  if (plan.status !== 'published') throw new TestDayError('not_published', 'This plan is still a draft', 409)
  plan.status = 'draft'
  plan.updatedBy = userId
  await plan.save()
  // Every row: one whose test tutor was cleared after publishing was unflagged then.
  await markSessions(plan, false, plan.rows)
  const n = await names(plan)
  for (const id of ids(plan.rows.filter(r => r.testTutorId).map(r => r.testTutorId))) {
    const t = n.tutor.get(id)
    if (!t?.userId) continue
    await createNotification({
      userId: t.userId, type: 'test_day_assigned',
      title: `Test day changed · ${dayLabel(plan.date)}`,
      body: 'The test day list was taken back to be changed. Wait for the new one before joining any class.',
      payload: { planId: String(plan._id), date: plan.date, link: LINK },
    })
  }
  return plan
}

/** Sessions made after publishing (the 10-minute job) are flagged too. */
export async function flagNewSessions(dateStr) {
  const plan = await TestDayPlan.findOne({ date: dateStr, status: 'published' }).select('date rows.studentId rows.slotId rows.start rows.testTutorId').lean()
  if (!plan) return 0
  const rows = plan.rows.filter(r => r.testTutorId)
  if (!rows.length) return 0
  const sessions = await ClassSession.find({ ...sessionsFilter(plan, rows.map(r => r.studentId)), testDay: { $ne: true } }).select('studentId slotId date scheduledStart').lean()
  const mine = rowSessions(plan, rows, sessions).map(s => s._id)
  if (!mine.length) return 0
  const res = await ClassSession.updateMany({ _id: { $in: mine } }, { $set: { testDay: true } })
  return res.modifiedCount || 0
}

// ── Reading ────────────────────────────────────────────────────────────────

/** Exams within DONE_WITHIN_DAYS of the date, latest per student. */
async function doneMap(date, studentIds) {
  if (!studentIds.length) return new Map()
  const list = await Assessment.find({
    studentId: { $in: studentIds },
    date: { $gte: new Date(`${addDays(date, -DONE_WITHIN_DAYS)}T00:00:00Z`), $lte: new Date(`${addDays(date, DONE_WITHIN_DAYS)}T23:59:59.999Z`) },
  }).select('studentId overallScore date testTeacherId').sort({ date: -1 }).lean()
  const m = new Map()
  for (const a of list) if (!m.has(String(a.studentId))) m.set(String(a.studentId), { assessmentId: String(a._id), score: a.overallScore ?? null })
  return m
}

/** How the test tutor gets into the class: the classroom, or the class's Meet link. */
async function joinInfo(plan, rows) {
  const state = await loadState()
  const slots = await ClassSlot.find({ _id: { $in: rows.map(r => r.slotId).filter(Boolean) } }).select('meetLink').lean()
  const slotLink = new Map(slots.map(s => [String(s._id), s.meetLink || '']))
  const tutors = await TutorProfile.find({ _id: { $in: ids(rows.map(r => r.regularTutorId)) } }).select('meetLink').lean()
  const tutorLink = new Map(tutors.map(t => [String(t._id), t.meetLink || '']))
  const sessions = await ClassSession.find(sessionsFilter(plan, rows.map(r => r.studentId))).select('studentId slotId date scheduledStart status').lean()
  const sessionOf = new Map()
  for (const s of sessions) {
    if (shiftDayOfSession(new Date(s.date).toISOString().slice(0, 10), s.scheduledStart) !== plan.date) continue
    sessionOf.set(String(s.slotId || s.studentId), s)
    if (!sessionOf.has(String(s.studentId))) sessionOf.set(String(s.studentId), s)
  }
  const m = new Map()
  for (const r of rows) {
    const s = sessionOf.get(String(r.slotId)) || sessionOf.get(String(r.studentId))
    m.set(String(r._id), {
      method: state.on && tutorInRollout(state.settings, r.regularTutorId) ? 'classroom' : 'meet',
      meetLink: slotLink.get(String(r.slotId)) || tutorLink.get(String(r.regularTutorId)) || '',
      sessionId: s ? String(s._id) : null,
      sessionStatus: s?.status || null,
    })
  }
  return m
}

export async function planView(plan, { onlyRows } = {}) {
  const rows = onlyRows || plan.rows
  const tutors = await TutorProfile.find({ _id: { $in: ids(rows.flatMap(r => [r.regularTutorId, r.testTutorId].filter(Boolean))) } }).select('name tutorId').lean()
  const tById = new Map(tutors.map(t => [String(t._id), { _id: String(t._id), name: t.name, tutorId: t.tutorId }]))
  const students = await Student.find({ _id: { $in: rows.map(r => r.studentId) } }).select('name rollNo').lean()
  const sById = new Map(students.map(s => [String(s._id), { _id: String(s._id), name: s.name, rollNo: s.rollNo || '' }]))
  const done = await doneMap(plan.date, rows.map(r => r.studentId))
  const join = await joinInfo(plan, rows)
  const out = rows
    .map(r => ({
      _id: String(r._id),
      student: sById.get(String(r.studentId)) || { _id: String(r.studentId), name: 'Student', rollNo: '' },
      start: r.start, end: r.end,
      regularTutor: tById.get(String(r.regularTutorId)) || null,
      testTutor: r.testTutorId ? tById.get(String(r.testTutorId)) || null : null,
      manual: Boolean(r.manual),
      done: done.get(String(r.studentId)) || null,
      join: join.get(String(r._id)),
    }))
    .sort((a, b) => rangeOf(a.start, a.end)[0] - rangeOf(b.start, b.end)[0] || a.student.name.localeCompare(b.student.name))
  const testers = new Set(out.filter(r => r.testTutor).map(r => r.testTutor._id))
  return {
    _id: String(plan._id), year: plan.year, month: plan.month, date: plan.date, status: plan.status,
    shuffledAt: plan.shuffledAt, publishedAt: plan.publishedAt,
    rows: out,
    counts: {
      students: out.length,
      assigned: out.filter(r => r.testTutor).length,
      unassigned: out.filter(r => !r.testTutor).length,
      done: out.filter(r => r.done).length,
      testers: testers.size,
    },
  }
}

/** Is this tutor the published test tutor for this class? (The classroom's join check.) */
export async function isTesterFor(session, tutorId) {
  if (!tutorId || !session) return false
  const day = shiftDayOfSession(new Date(session.date).toISOString().slice(0, 10), session.scheduledStart)
  const studentId = session.studentId?._id || session.studentId
  const plan = await TestDayPlan.findOne({
    date: day, status: 'published',
    rows: { $elemMatch: { studentId, testTutorId: tutorId } },
  }).select('_id').lean()
  return Boolean(plan)
}

/**
 * A tutor's test classes (published, from three days ago on) and the classes
 * of theirs a test tutor will join.
 */
export async function mine(tutorId) {
  const from = addDays(currentShiftDate(), -3)
  const plans = await TestDayPlan.find({
    status: 'published', date: { $gte: from },
    $or: [{ 'rows.testTutorId': tutorId }, { 'rows.regularTutorId': tutorId }],
  }).sort({ date: 1 })
  const tests = []
  const visitors = []
  for (const plan of plans) {
    const testRows = plan.rows.filter(r => String(r.testTutorId) === String(tutorId))
    const visitRows = plan.rows.filter(r => String(r.regularTutorId) === String(tutorId) && r.testTutorId)
    if (testRows.length) tests.push(...(await planView(plan, { onlyRows: testRows })).rows.map(r => ({ ...r, date: plan.date })))
    if (visitRows.length) visitors.push(...(await planView(plan, { onlyRows: visitRows })).rows.map(r => ({ ...r, date: plan.date, join: undefined })))
  }
  return { today: currentShiftDate(), tests, visitors }
}

/**
 * Active students with no exam in the last `days` days (default: Lesson
 * settings → testDueDays), the longest-waiting first.
 */
export async function testDue(days) {
  const s = await LessonSettings.getSettings()
  const window = Number(days) || s.testDay?.testDueDays || 30
  const students = await Student.find({ status: 'active' }).select('name rollNo joiningDate createdAt').lean()
  const last = await Assessment.aggregate([
    { $match: { studentId: { $in: students.map(x => x._id) } } },
    { $group: { _id: '$studentId', at: { $max: '$date' } } },
  ])
  const lastAt = new Map(last.map(x => [String(x._id), x.at]))
  const cutoff = Date.now() - window * 86400_000
  const due = students.filter(st => !lastAt.has(String(st._id)) || new Date(lastAt.get(String(st._id))).getTime() < cutoff)
  const slots = await ClassSlot.find({ studentId: { $in: due.map(x => x._id) }, active: true }).select('studentId tutorId').populate('tutorId', 'name').lean()
  const tutorOf = new Map()
  for (const sl of slots) if (!tutorOf.has(String(sl.studentId)) && sl.tutorId) tutorOf.set(String(sl.studentId), sl.tutorId.name)
  const rows = due.map(st => {
    const at = lastAt.get(String(st._id)) || null
    return {
      _id: String(st._id), name: st.name, rollNo: st.rollNo || '',
      tutorName: tutorOf.get(String(st._id)) || '',
      lastTestAt: at,
      daysSince: at ? Math.floor((Date.now() - new Date(at).getTime()) / 86400_000) : null,
    }
  }).sort((a, b) => (a.lastTestAt ? new Date(a.lastTestAt).getTime() : 0) - (b.lastTestAt ? new Date(b.lastTestAt).getTime() : 0) || a.name.localeCompare(b.name))
  return { days: window, total: rows.length, rows }
}
