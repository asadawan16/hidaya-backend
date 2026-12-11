// Smoke test for Phase 2 D3 — the monthly test day.
//
// Covers:
//   • the last working day (a month ending on a Sunday, an extra holiday)
//   • who tests whom: never the student's own tutor, never while teaching a
//     class of their own, never two tests at once, load spread, hand-picked
//     rows kept by a re-shuffle, nobody when nobody is free
//   • the plan is built from the weekday's slots: students on leave / left and
//     other weekdays are left out, one row per student (their first class,
//     a 1 AM class counts after a 9 PM one), tutors on leave don't test
//   • the picker's options and refusals (own tutor, teaching, inactive)
//   • publishing: classes of that shift-day are marked testDay (also ones made
//     later by the 10-minute job), the session's tutor never changes, test
//     tutors and class tutors are told; a published plan can't be re-shuffled
//     or deleted; a change after publishing tells the new test tutor
//   • a tutor's own list (tests + how to join; visitors to their classes)
//   • the classroom: the published test tutor joins as `tester:` (seen,
//     can talk, no idle sign-out), another tutor is refused, a teacher-silent
//     alert waits while the test tutor is in
//   • done = an exam within two days of the date; the test-due list
//   • who may see / change it; taking it back to a draft
//
// Runs against a THROWAWAY database (dbName hidaya_testday_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-test-day.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'

process.env.LIVEKIT_URL = 'wss://video.smoke.test'
process.env.LIVEKIT_API_KEY = 'APIsmoke'
process.env.LIVEKIT_API_SECRET = 'smoke-secret-that-is-long-enough-0123456789'
process.env.CLASSROOM_AI_SECRET = 'ai-smoke-secret'
process.env.CLASSROOM_FEATURES = 'all'

const { default: User } = await import('../models/User.js')
const { default: Role } = await import('../models/Role.js')
const { default: Student } = await import('../models/Student.js')
const { default: StudentLessonState } = await import('../models/StudentLessonState.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSlot } = await import('../models/ClassSlot.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: ClassCall } = await import('../models/ClassCall.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { default: LeaveRequest } = await import('../models/LeaveRequest.js')
const { default: Assessment } = await import('../models/Assessment.js')
const { default: AssessmentTemplate } = await import('../models/AssessmentTemplate.js')
const { default: LessonSettings } = await import('../models/LessonSettings.js')
const { default: Notification } = await import('../models/Notification.js')
const { default: TestDayPlan } = await import('../models/TestDayPlan.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { lastWorkingDay, weekdayOf, addDays, assignTesters, clashFor, rangeOf, shiftMinutes, shiftDayOfSession } = await import('../utils/testDay.js')
const { isTesterFor, testDue, testDateFor } = await import('../services/testDay.js')
const { currentShiftDate, generateSessionsForDay, tzDateInfo } = await import('../controllers/portalScheduleController.js')
const { setRoomServiceForTests } = await import('../services/livekit.js')
const { recordJoin, recordLeave, ingestAiEvents } = await import('../services/classroom.js')
const { default: portalTestDayRoutes } = await import('../routes/portalTestDayRoutes.js')
const { default: portalClassroomRoutes } = await import('../routes/portalClassroomRoutes.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

setRoomServiceForTests({
  async createRoom(o) { return { name: o.name } },
  async updateRoomMetadata() { return {} },
  async updateParticipant() { return {} },
  async removeParticipant() {},
  async deleteRoom() {},
  async listParticipants() { return [] },
  async sendData() {},
})

const SMOKE_DB = 'hidaya_testday_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([TestDayPlan.init(), ClassCall.init(), ClassroomSettings.init()])

const app = express()
app.use(express.json())
app.use('/api/portal/test-day', portalTestDayRoutes)
app.use('/api/portal/classroom', portalClassroomRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api/portal`
const tokenFor = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function call(user, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(user)}` },
    body: body ? JSON.stringify(body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch { /* empty body */ }
  return { status: res.status, data }
}

const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1]

try {
  console.log('\nThe last working day')
  ok(lastWorkingDay(2026, 5) === '2026-05-30', 'May 2026 ends on a Sunday → Saturday the 30th')
  ok(lastWorkingDay(2026, 5, ['2026-05-30']) === '2026-05-29', 'and with the 30th a holiday → Friday the 29th')
  ok(lastWorkingDay(2026, 11) === '2026-11-30' && lastWorkingDay(2027, 1) === '2027-01-30', 'Nov 2026 → the 30th (Monday); Jan 2027 → the 30th')
  ok(lastWorkingDay(2028, 2) === '2028-02-29', 'a leap February')
  ok(shiftMinutes('01:00') > shiftMinutes('21:00') && shiftMinutes('20:00') < shiftMinutes('21:00'), 'a 1 AM class comes after a 9 PM one in the shift')
  ok(shiftDayOfSession('2026-12-29', '01:30') === '2026-12-28' && shiftDayOfSession('2026-12-28', '21:00') === '2026-12-28', 'a session before 7 AM belongs to the previous shift-day')

  console.log('\nWho tests whom (pure)')
  const tutors = [
    { id: 'A', busy: [rangeOf('21:00', '22:00')] },
    { id: 'B', busy: [rangeOf('21:00', '21:30')] },
    { id: 'C', busy: [rangeOf('22:00', '22:30')] },
  ]
  const rows = [
    { key: '1', regularTutorId: 'A', start: '21:00', end: '21:30' },
    { key: '2', regularTutorId: 'A', start: '21:30', end: '22:00' },
    { key: '3', regularTutorId: 'B', start: '21:00', end: '21:30' },
    { key: '4', regularTutorId: 'C', start: '22:00', end: '22:30' },
  ]
  let picks = assignTesters(rows, tutors)
  ok(picks.get('1') === 'C' && picks.get('3') === 'C' ? false : true, 'never two tests at once for one tutor')
  ok(rows.every(r => picks.get(r.key) !== r.regularTutorId), 'never the student\'s own tutor', Object.fromEntries(picks))
  ok(picks.get('1') === 'C' && picks.get('3') === null, '9 PM: only C is free; the second 9 PM class has nobody', Object.fromEntries(picks))
  ok(picks.get('2') === 'B' && ['A', 'B'].includes(picks.get('4')), 'later classes go to whoever is free', Object.fromEntries(picks))
  picks = assignTesters([{ ...rows[0], manual: true, testTutorId: 'B' }, ...rows.slice(1)], tutors)
  ok(picks.get('1') === 'B', 'a row picked by hand is kept as it is')
  const spread = assignTesters(
    [1, 2, 3, 4].map(i => ({ key: String(i), regularTutorId: 'Z', start: `2${i}:00`, end: `2${i}:30` })),
    [{ id: 'P', busy: [] }, { id: 'Q', busy: [] }],
  )
  ok([...spread.values()].filter(v => v === 'P').length === 2 && [...spread.values()].filter(v => v === 'Q').length === 2, 'the load is spread (2 each)')
  ok(clashFor(rows[0], 'A') === 'own_tutor' && clashFor(rows[0], 'B', { busy: tutors[1].busy }) === 'teaching'
    && clashFor(rows[0], 'C', { tests: [rangeOf('21:15', '21:45')] }) === 'testing' && clashFor(rows[0], 'C') === '', 'the clash reasons')

  console.log('\nSetting up a school')
  const roles = {}
  for (const key of ['admin', 'principal', 'coordinator', 'tutor', 'student']) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id] })
  const admin = await mkUser('admin', 'admin')
  const principal = await mkUser('principal', 'principal')
  const coord = await mkUser('coord', 'coordinator')
  const tutor = {}, tUser = {}
  for (const [k, extra] of [['A', { meetLink: 'https://meet.google.com/tutor-a' }], ['B', {}], ['C', {}], ['D', {}], ['F', {}], ['L', {}], ['X', { status: 'inactive' }]]) {
    tUser[k] = await mkUser(`tutor${k.toLowerCase()}`, 'tutor')
    tutor[k] = await TutorProfile.create({ tutorId: `T-${k}`, userId: tUser[k]._id, name: `Tutor ${k}`, ...extra })
    tUser[k].linkedTutorId = tutor[k]._id
    await tUser[k].save()
  }
  const stUser = await mkUser('student1', 'student')
  const st = {}
  for (const k of [1, 2, 3, 4, 5, 6]) st[k] = await Student.create({ name: `Student ${k}`, rollNo: `HID-${k}`, status: 'active' })
  st.leave = await Student.create({ name: 'On Leave', rollNo: 'HID-L', status: 'leave' })
  st.left = await Student.create({ name: 'Has Left', rollNo: 'HID-X', status: 'left' })
  // Lesson setup done for everyone (the Dec 2026 first-class gate is tested in smoke-lesson-plan).
  for (const x of Object.values(st)) await StudentLessonState.create({ studentId: x._id, plan: { setupAt: new Date() } })
  stUser.linkedStudentId = st[1]._id
  await stUser.save()

  // Next month's test day, so publishing is never "in the past".
  const today = currentShiftDate()
  const nm = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); nm.setUTCMonth(nm.getUTCMonth() + 1)
  const Y = nm.getUTCFullYear(), M = nm.getUTCMonth() + 1
  const D = await testDateFor(Y, M)
  const dow = weekdayOf(D)
  ok(D === lastWorkingDay(Y, M), `next month's test day is ${D}`)

  const slot = (s, t, start, extra = {}) => ClassSlot.create({ studentId: s._id, tutorId: t._id, dayOfWeek: dow, startTime: start, durationMinutes: 30, ...extra })
  await slot(st[1], tutor.A, '21:00', { meetLink: 'https://meet.google.com/slot-1' })
  await slot(st[2], tutor.A, '21:30')
  await slot(st[3], tutor.B, '21:00')
  await slot(st[4], tutor.C, '22:00')
  await slot(st[4], tutor.C, '01:00') // a second class the same shift — one test only
  await slot(st[5], tutor.D, '01:00')
  await slot(st[6], tutor.L, '20:00')
  await slot(st.leave, tutor.B, '23:00')
  await slot(st.left, tutor.B, '23:30')
  await ClassSlot.create({ studentId: st[1]._id, tutorId: tutor.A._id, dayOfWeek: (dow + 1) % 7, startTime: '21:00' })
  await LeaveRequest.create({ tutorId: tutor.L._id, requestedBy: tUser.L._id, leaveType: 'casual', reason: 'Away', startDate: new Date(`${D}T00:00:00Z`), endDate: new Date(`${D}T00:00:00Z`), status: 'approved' })

  console.log('\nWho may see and change it')
  let r = await call(tUser.A, 'GET', `/test-day?year=${Y}&month=${M}`)
  ok(r.status === 403, 'a tutor can\'t see the whole plan')
  r = await call(stUser, 'GET', '/test-day/mine')
  ok(r.status === 403, 'a student account is refused')
  r = await call(principal, 'GET', `/test-day?year=${Y}&month=${M}`)
  ok(r.status === 200 && r.data.plan === null && r.data.suggestedDate === D, 'the principal sees the month: no plan yet, the suggested date', r.data)
  r = await call(principal, 'POST', '/test-day/shuffle', { year: Y, month: M })
  ok(r.status === 403, 'the principal can\'t shuffle (no schedule.manage)')
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M, date: `${Y}-${String(M === 12 ? 1 : M + 1).padStart(2, '0')}-02` })
  ok(r.status === 400 && r.data.code === 'bad_date', 'a date outside the month is refused')
  const MM = String(M).padStart(2, '0')
  const sunday = [1, 2, 3, 4, 5, 6, 7].map(d => `${Y}-${MM}-0${d}`).find(x => weekdayOf(x) === 0)
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M, date: sunday })
  ok(r.status === 400 && r.data.code === 'off_day' && /Sunday/.test(r.data.error), 'a Sunday is refused in plain words', r.data)
  const holiday = addDays(sunday, 1)
  await LessonSettings.updateOne({ key: 'default' }, { $set: { 'testDay.holidays': [holiday] } })
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M, date: holiday })
  ok(r.status === 400 && r.data.code === 'off_day' && /holiday/.test(r.data.error), 'a Lesson settings holiday is refused', r.data)
  r = await call(principal, 'GET', `/test-day?year=${Y}&month=${M}`)
  ok(r.data.holidays?.includes(holiday) && r.data.plan === null, 'the month comes with the holidays (for the date box), and nothing was saved')
  await LessonSettings.updateOne({ key: 'default' }, { $set: { 'testDay.holidays': [] } })
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M, date: `${Y}-${MM}-32` })
  ok(r.status === 400 && r.data.code === 'bad_date', 'a date that does not exist is refused')

  console.log('\nShuffle')
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M })
  ok(r.status === 200 && r.data.date === D && r.data.status === 'draft', 'the coordinator builds the draft', r.data)
  let plan = r.data
  const rowOf = (p, k) => p.rows.find(x => x.student._id === String(st[k]._id))
  ok(plan.rows.length === 6, 'one row per studying student with a class that day (leave, left and other days out)', plan.rows.map(x => x.student.name))
  ok(rowOf(plan, 4)?.start === '22:00', 'a student with two classes is tested in the first (10 PM before 1 AM)')
  const busyOf = { [tutor.A._id]: [rangeOf('21:00', '22:00')], [tutor.B._id]: [rangeOf('21:00', '21:30')], [tutor.C._id]: [rangeOf('22:00', '22:30'), rangeOf('01:00', '01:30')], [tutor.D._id]: [rangeOf('01:00', '01:30')] }
  const valid = (p) => p.rows.every(row => {
    if (!row.testTutor) return true
    const span = rangeOf(row.start, row.end)
    const others = p.rows.filter(o => o._id !== row._id && o.testTutor?._id === row.testTutor._id).map(o => rangeOf(o.start, o.end))
    return row.testTutor._id !== row.regularTutor._id
      && !(busyOf[row.testTutor._id] || []).some(b => overlaps(b, span))
      && !others.some(o => overlaps(o, span))
  })
  ok(valid(plan), 'every pick: not their own tutor, not while teaching, not two at once')
  ok(!plan.rows.some(x => [String(tutor.L._id), String(tutor.X._id), String(tutor.F._id)].includes(x.testTutor?._id)), 'nobody on leave, inactive or off shift is drawn')
  ok(plan.counts.students === 6 && plan.counts.assigned + plan.counts.unassigned === 6, 'the counts add up', plan.counts)
  ok(rowOf(plan, 1).join.method === 'meet' && rowOf(plan, 1).join.meetLink === 'https://meet.google.com/slot-1', 'join: the class\'s own Meet link')
  ok(rowOf(plan, 2).join.meetLink === 'https://meet.google.com/tutor-a', 'join: else the class tutor\'s link')

  console.log('\nPicking by hand')
  const row1 = rowOf(plan, 1)
  r = await call(coord, 'GET', `/test-day/${plan._id}/rows/${row1._id}/options`)
  const opt = (k) => r.data.tutors.find(t => t._id === String(tutor[k]._id))
  ok(r.status === 200 && opt('A').clash === 'own_tutor' && opt('B').clash === 'teaching' && opt('F').clash === '' && opt('F').working === false, 'options: own tutor, teaching, free (off shift)', r.data.tutors)
  ok(!opt('X'), 'inactive tutors are not offered')
  ok(opt('L')?.clash === 'on_leave', 'a tutor on approved leave that day shows as on leave', opt('L'))
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row1._id}`, { testTutorId: String(tutor.L._id) })
  ok(r.status === 409 && r.data.code === 'on_leave', 'and is refused when picked by hand')
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row1._id}`, { testTutorId: String(tutor.A._id) })
  ok(r.status === 400 && r.data.code === 'own_tutor', 'the student\'s own tutor is refused')
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row1._id}`, { testTutorId: String(tutor.B._id) })
  ok(r.status === 409 && r.data.code === 'teaching', 'a tutor teaching then is refused')
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row1._id}`, { testTutorId: String(tutor.X._id) })
  ok(r.status === 400 && r.data.code === 'bad_tutor', 'an inactive tutor is refused')
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row1._id}`, { testTutorId: String(tutor.F._id) })
  ok(r.status === 200 && rowOf(r.data, 1).testTutor?._id === String(tutor.F._id) && rowOf(r.data, 1).manual, 'a free tutor is set and marked as picked by hand')
  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M })
  ok(r.status === 200 && rowOf(r.data, 1).testTutor?._id === String(tutor.F._id) && valid(r.data), 'a re-shuffle keeps the hand-picked row and stays valid')
  plan = r.data

  console.log('\nPublishing')
  const made = await generateSessionsForDay(D)
  ok(made === 7, 'the day\'s classes exist before publishing (7: student 4 has two)', made)
  await generateSessionsForDay(addDays(D, 7)) // the same weekday a week later
  const before = await Notification.countDocuments({ type: 'test_day_assigned' })
  r = await call(coord, 'POST', `/test-day/${plan._id}/publish`)
  ok(r.status === 200 && r.data.status === 'published', 'published')
  const shiftSessions = async () => (await ClassSession.find({ date: { $gte: new Date(`${D}T00:00:00Z`), $lte: new Date(`${addDays(D, 1)}T23:59:59Z`) } }).lean())
    .filter(s => shiftDayOfSession(tzDateInfo(s.date).dateStr, s.scheduledStart) === D)
  let sessions = await shiftSessions()
  const dbPlan = await TestDayPlan.findById(plan._id).lean()
  const testedSlots = new Set(dbPlan.rows.filter(x => x.testTutorId).map(x => String(x.slotId)))
  ok(sessions.length === 7 && testedSlots.size > 0 && sessions.every(s => Boolean(s.testDay) === testedSlots.has(String(s.slotId))), 'only each row\'s own class with a test tutor is marked testDay', sessions.map(s => [s.scheduledStart, s.testDay]))
  ok(sessions.some(s => s.scheduledStart === '01:00' && s.testDay) && !sessions.find(s => String(s.studentId) === String(st[4]._id) && s.scheduledStart === '01:00')?.testDay, 'a 1 AM test class is marked; a student\'s second class that day is not')
  const slotsByStudent = await ClassSlot.find({ dayOfWeek: dow }).lean()
  ok(sessions.every(s => String(s.tutorId) === String(slotsByStudent.find(x => String(x._id) === String(s.slotId)).tutorId)), 'the session\'s tutor never changes')
  const later = await ClassSession.find({ date: { $gte: new Date(`${addDays(D, 7)}T00:00:00Z`) } }).lean()
  ok(later.length > 0 && later.every(s => !s.testDay), 'the next week\'s classes are not test classes')
  const fNotes = await Notification.find({ type: 'test_day_assigned', userId: tUser.F._id }).lean()
  ok(fNotes.length === 1 && /You test 1 student/.test(fNotes[0].body) && fNotes[0].payload?.link === '/portal/assessments?tab=test-day', 'the test tutor is told who and when', fNotes[0]?.body)
  const aNotes = await Notification.find({ type: 'test_day_assigned', userId: tUser.A._id }).lean()
  ok(aNotes.some(n => /joins/.test(n.body) && /Tutor F/.test(n.body)), 'the class tutor is told who joins their class', aNotes.map(n => n.body))
  ok(await Notification.countDocuments({ type: 'test_day_assigned' }) > before, 'notifications were stored (the type is in the enum)')

  // The 10-minute job: a class made after publishing is marked too.
  const s3 = sessions.find(s => String(s.studentId) === String(st[3]._id))
  await ClassSession.deleteOne({ _id: s3._id })
  await generateSessionsForDay(D)
  const s3again = await ClassSession.findOne({ studentId: st[3]._id, date: s3.date }).lean()
  ok(s3again && s3again._id.toString() !== s3._id.toString() && s3again.testDay === true, 'a class made after publishing is marked testDay too')

  r = await call(coord, 'POST', '/test-day/shuffle', { year: Y, month: M })
  ok(r.status === 409 && r.data.code === 'published', 'a published plan can\'t be re-shuffled')
  r = await call(coord, 'DELETE', `/test-day/${plan._id}`)
  ok(r.status === 409, 'or deleted')

  const row2 = rowOf(plan, 2)
  const keyOf = (id) => Object.keys(tutor).find(k => String(tutor[k]._id) === String(id))
  const bodiesOf = async (k) => (await Notification.find({ type: 'test_day_assigned', userId: tUser[k]._id }).lean()).map(n => n.body)
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row2._id}`, { testTutorId: String(tutor.F._id) })
  ok(r.status === 200 && rowOf(r.data, 2).testTutor?._id === String(tutor.F._id), 'after publishing a row can still change (F tests 9 PM and 9:30 PM)')
  ok(await Notification.countDocuments({ type: 'test_day_assigned', userId: tUser.F._id }) === 2, 'the new test tutor is told at once')
  const prev2 = keyOf(row2.testTutor?._id)
  ok(!prev2 || (await bodiesOf(prev2)).some(b => /no longer test Student 2/.test(b)), 'the test tutor taken off the row is told', prev2)
  ok((await bodiesOf('A')).some(b => /Tutor F now joins your class with Student 2/.test(b)), 'the class tutor is told who comes now')

  const row3 = rowOf(plan, 3)
  r = await call(coord, 'PATCH', `/test-day/${plan._id}/rows/${row3._id}`, { testTutorId: null })
  ok(r.status === 200 && !rowOf(r.data, 3).testTutor, 'a published row can be left without a test tutor')
  ok((await bodiesOf('B')).some(b => /Nobody joins your class with Student 3/.test(b)), 'the class tutor is told nobody comes now')
  const prev3 = keyOf(row3.testTutor?._id)
  ok(!prev3 || (await bodiesOf(prev3)).some(b => /no longer test Student 3/.test(b)), 'and so is the test tutor taken off it', prev3)
  ok(!(await shiftSessions()).find(s => String(s.studentId) === String(st[3]._id))?.testDay, 'that class is no longer a test class')

  console.log('\nA tutor\'s own list')
  r = await call(tUser.F, 'GET', '/test-day/mine')
  ok(r.status === 200 && r.data.tests.length === 2 && r.data.tests.every(x => x.date === D), 'the test tutor sees their two tests', r.data)
  ok(r.data.tests[0].start === '21:00' && r.data.tests[0].join.meetLink === 'https://meet.google.com/slot-1' && r.data.tests[0].join.sessionId, 'in time order, with the Meet link and the class')
  r = await call(tUser.A, 'GET', '/test-day/mine')
  ok(r.status === 200 && r.data.visitors.length === 2 && r.data.visitors.every(v => v.testTutor?.name === 'Tutor F' && !v.join), 'the class tutor sees who visits (no join links)', r.data.visitors)

  const sess2 = (await shiftSessions()).find(s => String(s.studentId) === String(st[2]._id))
  ok(await isTesterFor(sess2, tutor.F._id) === true, 'isTesterFor: the published test tutor')
  ok(await isTesterFor(sess2, tutor.C._id) === false, 'isTesterFor: anyone else is not')
  const sess2later = later.find(s => String(s.studentId) === String(st[2]._id))
  ok(await isTesterFor(sess2later, tutor.F._id) === false, 'isTesterFor: not on another day')

  console.log('\nJoining in the classroom')
  await ClassroomSettings.updateOne({ key: 'default' }, { $set: { enabled: true, rollout: 'all' } }, { upsert: true })
  // A plan for the shift in progress, and a class starting now.
  const nowPk = new Date(Date.now() + 5 * 3600_000)
  const phys = nowPk.toISOString().slice(0, 10)
  const hhmm = nowPk.toISOString().slice(11, 16)
  const shiftNow = shiftDayOfSession(phys, hhmm)
  const [cy, cm] = shiftNow.split('-').map(Number)
  if (cy === Y && cm === M) throw new Error('unexpected: the shift in progress is in next month')
  const end = new Date(nowPk.getTime() + 30 * 60_000).toISOString().slice(11, 16)
  const live = await ClassSession.create({ studentId: st[2]._id, tutorId: tutor.A._id, date: new Date(`${phys}T00:00:00Z`), scheduledStart: hhmm, scheduledEnd: end, status: 'scheduled' })
  await TestDayPlan.create({ year: cy, month: cm, date: shiftNow, status: 'published', rows: [{ studentId: st[2]._id, start: hhmm, end, regularTutorId: tutor.A._id, testTutorId: tutor.F._id }] })
  r = await call(tUser.F, 'POST', `/classroom/sessions/${live._id}/join`, {})
  ok(r.status === 200 && r.data.kind === 'tester' && r.data.identity === `tester:${tUser.F._id}`, 'the test tutor joins as tester', r.data)
  const claims = r.status === 200 ? jwt.verify(r.data.token, process.env.LIVEKIT_API_SECRET) : {}
  ok(claims.video?.canPublish === true && !claims.video?.hidden && r.data.hidden === false, 'seen and heard: can publish, not hidden', claims.video)
  ok(r.data.monitor === undefined && r.data.testDay === true && !r.data.lessonSession, 'no idle sign-out, no lesson form, marked as test day')
  ok(JSON.parse(claims.metadata || '{}').monitor === false, 'runs nothing in the room (not a monitor)')
  r = await call(tUser.C, 'POST', `/classroom/sessions/${live._id}/join`, {})
  ok(r.status === 403 && r.data.code === 'not_yours', 'another tutor is refused')
  r = await call(tUser.A, 'POST', `/classroom/sessions/${live._id}/join`, {})
  ok(r.status === 200 && r.data.kind === 'tutor', 'the class tutor still joins as the tutor')

  const callDoc = await ClassCall.findOne({ sessionId: live._id })
  await recordJoin(callDoc, `tutor:${tutor.A._id}`, 'tutor', new Date(), 'Tutor A')
  await recordJoin(callDoc, `tester:${tUser.F._id}`, 'tester', new Date(), 'tutorf')
  await ingestAiEvents(callDoc.roomName, [{ type: 'alert', kind: 'teacher_silent', at: Date.now(), identity: `tutor:${tutor.A._id}` }])
  let c = await ClassCall.findById(callDoc._id).lean()
  ok(c.participants.some(p => p.kind === 'tester') && !c.alerts.some(a => a.kind === 'teacher_silent'), 'teacher silent waits while the test tutor is in')
  await recordLeave(await ClassCall.findById(callDoc._id), `tester:${tUser.F._id}`, new Date())
  await ingestAiEvents(callDoc.roomName, [{ type: 'alert', kind: 'teacher_silent', at: Date.now(), identity: `tutor:${tutor.A._id}` }])
  c = await ClassCall.findById(callDoc._id).lean()
  ok(c.alerts.some(a => a.kind === 'teacher_silent'), 'and is raised again once they have left')

  console.log('\nDone and test due')
  const tpl = await AssessmentTemplate.create({ name: 'Monthly', sections: [] })
  await Assessment.create({ studentId: st[1]._id, templateId: tpl._id, date: new Date(`${addDays(D, 1)}T00:00:00Z`), testTeacherId: tutor.F._id, regularTeacherId: tutor.A._id, overallScore: 82 })
  r = await call(principal, 'GET', `/test-day?year=${Y}&month=${M}`)
  ok(rowOf(r.data.plan, 1).done?.score === 82 && r.data.plan.counts.done === 1 && !rowOf(r.data.plan, 2).done, 'an exam the day after counts as done; others still pending', r.data.plan.counts)
  await Assessment.create({ studentId: st[3]._id, templateId: tpl._id, date: new Date(Date.now() - 40 * 86400_000) })
  await Assessment.create({ studentId: st[5]._id, templateId: tpl._id, date: new Date(Date.now() - 5 * 86400_000) })
  const due = await testDue()
  const dueIds = due.rows.map(x => x._id)
  ok(due.days === 30 && dueIds.includes(String(st[3]._id)) && !dueIds.includes(String(st[5]._id)), 'test due: 40 days ago is due, 5 days ago is not')
  ok(!dueIds.includes(String(st.left._id)) && !dueIds.includes(String(st.leave._id)), 'only active students')
  ok(due.rows[0].lastTestAt === null && dueIds.indexOf(String(st[3]._id)) > dueIds.indexOf(String(st[2]._id)), 'never tested first')
  ok(due.rows.find(x => x._id === String(st[3]._id))?.tutorName === 'Tutor B' && due.rows.find(x => x._id === String(st[3]._id)).daysSince === 40, 'with their tutor and the days since')
  await LessonSettings.updateOne({ key: 'default' }, { $set: { 'testDay.testDueDays': 60 } })
  ok(!(await testDue()).rows.some(x => x._id === String(st[3]._id)), 'the window follows Lesson settings')
  r = await call(principal, 'GET', '/test-day/due?days=30')
  ok(r.status === 200 && r.data.days === 30 && r.data.rows.some(x => x._id === String(st[3]._id)), 'GET /due?days=30')
  r = await call(tUser.A, 'GET', '/test-day/due')
  ok(r.status === 403, 'tutors don\'t get the school-wide due list')

  console.log('\nBack to a draft')
  const fBefore = await Notification.countDocuments({ type: 'test_day_assigned', userId: tUser.F._id })
  r = await call(coord, 'POST', `/test-day/${plan._id}/unpublish`)
  ok(r.status === 200 && r.data.status === 'draft', 'taken back to a draft')
  sessions = await shiftSessions()
  ok(sessions.every(s => !s.testDay), 'the classes are no longer marked')
  ok(await Notification.countDocuments({ type: 'test_day_assigned', userId: tUser.F._id }) === fBefore + 1, 'the test tutors are told it changed')
  r = await call(tUser.F, 'GET', '/test-day/mine')
  ok(r.data.tests.every(x => x.date !== D), 'a draft is not in anyone\'s list')
  r = await call(coord, 'DELETE', `/test-day/${plan._id}`)
  ok(r.status === 200 && !(await TestDayPlan.findById(plan._id)), 'a draft can be deleted')

  const past = addDays(today, -40)
  const [py, pm] = past.split('-').map(Number)
  const old = await TestDayPlan.create({ year: py, month: pm, date: past, rows: [{ studentId: st[1]._id, start: '21:00', end: '21:30', regularTutorId: tutor.A._id, testTutorId: tutor.F._id }] })
  r = await call(coord, 'POST', `/test-day/${old._id}/publish`)
  ok(r.status === 400 && r.data.code === 'past', 'a day that has gone can\'t be published')
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  server.close()
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
