// Smoke test for Phase 2 A8 — auto-missed classes and the "missed N in a row" alert.
//
// Covers:
//   • missed_streak / needs_attention are valid notification types
//   • the job does nothing while switched off; the preview lists what it would mark
//   • job windows: ≥ autoMarkAfterMinutes after the end, never `started`, never
//     completed, never before it was switched on, never past the look-back
//   • reasons: not_started, student_leave (student on leave), tutor_absent
//     (classroom: student came, tutor never did); attendance stays blank
//   • a class the classroom already marked missed is not marked again; a second run marks nothing
//   • one note per tutor and one for the coordinator
//   • Mark missed with a reason; only the student's own absences count
//   • the streak alert goes out once at the threshold, skips excused misses,
//     resets when a class is held, and fires again on a new streak
//   • my-attendance and the progress view leave excused misses out
//   • the Lesson settings preview + switch (lesson.settings only)
//
// Runs against a THROWAWAY database (dbName hidaya_auto_missed_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-auto-missed.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import ClassSession from '../models/ClassSession.js'
import ClassCall from '../models/ClassCall.js'
import Notification from '../models/Notification.js'
import LessonSettings from '../models/LessonSettings.js'
import StudentLessonState from '../models/StudentLessonState.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { runAutoMissed, findAutoMissed } from '../services/autoMissed.js'
import portalScheduleRoutes from '../routes/portalScheduleRoutes.js'
import portalLessonRoutes from '../routes/portalLessonRoutes.js'
import portalStudentProgressRoutes from '../routes/portalStudentProgressRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_auto_missed_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
// Hard stop: everything below writes, and the finally block DROPS the database.
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

const app = express()
app.use(express.json())
app.use('/api/portal/schedule', portalScheduleRoutes)
app.use('/api/portal/lessons', portalLessonRoutes)
app.use('/api/portal/student-progress', portalStudentProgressRoutes)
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

const MIN = 60_000
const NOW = Date.now()
// A 30-minute class that ENDED at `endMs`, stored as the schedule stores it:
// the PKT calendar day at UTC midnight + PKT 'HH:MM' times.
function classEndingAt(endMs) {
  const pkt = (ms) => new Date(ms + 5 * 60 * MIN)
  const s = pkt(endMs - 30 * MIN)
  const e = pkt(endMs)
  const hhmm = (d) => d.toISOString().slice(11, 16)
  return { date: new Date(`${s.toISOString().slice(0, 10)}T00:00:00Z`), scheduledStart: hhmm(s), scheduledEnd: hhmm(e) }
}

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('admin', 'admin')
  const coord = await mkUser('coord', 'coordinator')
  const uA = await mkUser('tutora', 'tutor')
  const uB = await mkUser('tutorb', 'tutor')
  const tA = await TutorProfile.create({ tutorId: 'T-A', userId: uA._id, name: 'Tutor A' })
  const tB = await TutorProfile.create({ tutorId: 'T-B', userId: uB._id, name: 'Tutor B' })
  uA.linkedTutorId = tA._id; await uA.save()
  uB.linkedTutorId = tB._id; await uB.save()
  const stUser = await mkUser('student1', 'student')
  const s1 = await Student.create({ name: 'Student One', rollNo: 'HID-1', status: 'active', userId: stUser._id })
  stUser.linkedStudentId = s1._id; await stUser.save()
  const sLeave = await Student.create({ name: 'On Leave', rollNo: 'HID-2', status: 'leave', leaveStartDate: new Date(NOW - 10 * 86400_000) })
  const s3 = await Student.create({ name: 'Student Three', rollNo: 'HID-3', status: 'active' })

  const mk = (endMs, extra = {}) => ClassSession.create({ studentId: s1._id, tutorId: tA._id, status: 'scheduled', ...classEndingAt(endMs), ...extra })

  console.log('\nNotification types')
  for (const type of ['missed_streak', 'needs_attention']) {
    let valid = true
    try { await new Notification({ userId: uA._id, type, title: 't' }).validate() } catch { valid = false }
    ok(valid, `${type} is in the Notification enum`)
  }

  console.log('\nJob windows')
  const due = await mk(NOW - 4 * 60 * MIN)                                         // → not_started
  const fresh = await mk(NOW - 60 * MIN)                                           // too soon
  const started = await mk(NOW - 4 * 60 * MIN, { status: 'started', tutorStartedAt: new Date(NOW - 5 * 60 * MIN) })
  const completed = await mk(NOW - 5 * 60 * MIN, { status: 'completed', attendance: 'on_time' })
  const beforeOn = await mk(NOW - 9 * 60 * MIN)                                    // ended before it was switched on
  const ancient = await mk(NOW - 6 * 86400_000)                                    // past the look-back
  const leave = await ClassSession.create({ studentId: sLeave._id, tutorId: tB._id, status: 'scheduled', ...classEndingAt(NOW - 4 * 60 * MIN) })
  const tutorAway = await mk(NOW - 3.5 * 60 * MIN)
  await ClassCall.create({ sessionId: tutorAway._id, studentId: s1._id, tutorId: tA._id, roomName: `cls_${tutorAway._id}`, studentFirstJoinedAt: new Date(NOW - 4 * 60 * MIN) })
  const byClassroom = await mk(NOW - 4 * 60 * MIN, { status: 'missed', attendance: 'no_show', missedBy: 'classroom', missedReason: 'student_absent', autoMissed: true })

  let n = await runAutoMissed({ now: NOW })
  ok(n === 0, 'switched off: the job marks nothing', String(n))
  ok((await ClassSession.findById(due._id).lean()).status === 'scheduled', 'switched off: the class stays scheduled')

  let r = await call(uA, 'GET', '/lessons/settings/missed-preview')
  ok(r.status === 403, 'a tutor cannot see the preview', String(r.status))
  r = await call(admin, 'GET', '/lessons/settings/missed-preview')
  ok(r.status === 200 && r.data.enabled === false, 'admin reads the preview while it is off', JSON.stringify(r.data)?.slice(0, 200))
  const previewIds = new Set((r.data?.classes || []).map(c => String(c.sessionId)))
  ok(previewIds.has(String(due._id)) && previewIds.has(String(beforeOn._id)), 'preview (off) lists due classes, ignoring the switch-on time')
  ok(!previewIds.has(String(fresh._id)) && !previewIds.has(String(started._id)) && !previewIds.has(String(completed._id)) && !previewIds.has(String(ancient._id)) && !previewIds.has(String(byClassroom._id)),
    'preview leaves out too-recent, started, completed, ancient and already-missed classes')
  ok(r.data?.counts?.student_leave === 1 && r.data?.counts?.tutor_absent === 1, 'preview counts the reasons', JSON.stringify(r.data?.counts))
  const leaveRow = r.data?.classes?.find(c => String(c.sessionId) === String(leave._id))
  ok(leaveRow?.student?.name === 'On Leave' && leaveRow?.tutor?.name === 'Tutor B', 'preview rows carry student and tutor names')

  r = await call(admin, 'PUT', '/lessons/settings', { missed: { jobEnabled: true } })
  ok(r.status === 200 && r.data.missed?.jobEnabled === true && r.data.missed?.enabledAt, 'switching it on stamps enabledAt')
  // Pretend it was switched on 6 hours ago, so `beforeOn` (ended 9 h ago) is older.
  await LessonSettings.updateOne({ key: 'default' }, { $set: { 'missed.enabledAt': new Date(NOW - 6 * 60 * MIN) } })

  n = await runAutoMissed({ now: NOW })
  ok(n === 3, 'the job marks exactly the three due classes', String(n))
  const get = async (doc) => ClassSession.findById(doc._id).lean()
  const dueAfter = await get(due)
  ok(dueAfter.status === 'missed' && dueAfter.missedReason === 'not_started' && dueAfter.missedBy === 'job' && dueAfter.autoMissed === true, 'never-started class → missed / not_started / job / auto')
  ok(dueAfter.attendance === '', 'a not-started class is not a no-show')
  const leaveAfter = await get(leave)
  ok(leaveAfter.status === 'missed' && leaveAfter.missedReason === 'student_leave', 'student on leave → student_leave')
  const awayAfter = await get(tutorAway)
  ok(awayAfter.status === 'missed' && awayAfter.missedReason === 'tutor_absent', 'classroom: student came, tutor never did → tutor_absent')
  ok((await get(fresh)).status === 'scheduled', 'a class that ended an hour ago is left alone')
  ok((await get(started)).status === 'started', 'a started class is never touched')
  ok((await get(completed)).status === 'completed', 'a completed class is never touched')
  ok((await get(beforeOn)).status === 'scheduled', 'a class that ended before it was switched on is left alone')
  ok((await get(ancient)).status === 'scheduled', 'a class past the look-back is left alone')
  const bc = await get(byClassroom)
  ok(bc.missedBy === 'classroom' && bc.missedReason === 'student_absent', 'the classroom-marked class is not re-marked')

  ok(await Notification.countDocuments({ userId: uA._id, type: 'session_missed' }) === 1, 'tutor A gets one note for both of their classes')
  const noteA = await Notification.findOne({ userId: uA._id, type: 'session_missed' }).lean()
  ok(/did not join/.test(noteA?.body || '') && /never started/.test(noteA?.body || ''), 'the note says which were never started and which the tutor did not join', noteA?.body)
  ok(await Notification.countDocuments({ userId: uB._id, type: 'session_missed' }) === 0, 'no note for a class during leave')
  ok(await Notification.countDocuments({ userId: coord._id, type: 'session_missed' }) === 1, 'the coordinator gets one summary note')
  ok(await Notification.countDocuments({ userId: stUser._id, type: 'session_missed' }) === 0, 'the student is not told they missed a never-started class')
  n = await runAutoMissed({ now: NOW })
  ok(n === 0, 'a second run marks nothing', String(n))
  ok((await findAutoMissed({ now: NOW })).length === 0, 'nothing left due')

  console.log('\nMark missed with a reason')
  const tAbs = await mk(NOW - 2 * 86400_000)
  r = await call(uA, 'POST', `/schedule/sessions/${tAbs._id}/missed`, { reason: 'tutor_absent' })
  ok(r.status === 200 && r.data.missedReason === 'tutor_absent' && r.data.attendance === '' && r.data.missedBy === 'tutor', 'tutor marks a class missed as tutor-absent', JSON.stringify(r.data)?.slice(0, 160))
  const bogus = await mk(NOW - 2 * 86400_000 + 60 * MIN)
  r = await call(uA, 'POST', `/schedule/sessions/${bogus._id}/missed`, { reason: 'not_started' })
  ok(r.status === 200 && r.data.missedReason === 'student_absent' && r.data.attendance === 'no_show', "a person can't use the job's reason — it falls back to the student's absence")
  await ClassSession.updateOne({ _id: bogus._id }, { $set: { status: 'completed', attendance: 'on_time' }, $unset: { missedReason: 1, missedBy: 1 } })

  console.log('\nThree in a row')
  await StudentLessonState.deleteMany({})
  await Notification.deleteMany({ type: 'missed_streak' })
  // s3's history: a held class, then misses with a not-started class in between.
  const s3c = (daysAgo, extra = {}) => ClassSession.create({ studentId: s3._id, tutorId: tA._id, status: 'scheduled', ...classEndingAt(NOW - daysAgo * 86400_000), ...extra })
  await s3c(9, { status: 'completed', attendance: 'on_time' })
  const m1 = await s3c(8), m2 = await s3c(7)
  await s3c(6, { status: 'missed', missedReason: 'not_started', missedBy: 'job', autoMissed: true })
  const m3 = await s3c(5), m4 = await s3c(4), held = await s3c(3)
  const m5 = await s3c(2.5), m6 = await s3c(2.2), m7 = await s3c(2.1)

  await call(uA, 'POST', `/schedule/sessions/${m1._id}/missed`, {})
  await call(uA, 'POST', `/schedule/sessions/${m2._id}/missed`, {})
  let st = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  ok(st?.missedStreak?.count === 2 && !st?.missedStreak?.alertedAt, 'two in a row: counted, no alert yet', JSON.stringify(st?.missedStreak))
  await call(uA, 'POST', `/schedule/sessions/${m3._id}/missed`, {})
  st = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  ok(st?.missedStreak?.count === 3 && st?.missedStreak?.alertedAt, 'three in a row (the not-started class skipped): alerted', JSON.stringify(st?.missedStreak))
  ok(await Notification.countDocuments({ userId: coord._id, type: 'missed_streak' }) === 1, 'the coordinator is told once')
  ok(await Notification.countDocuments({ userId: uA._id, type: 'missed_streak' }) === 1, 'the tutor is told once')
  const note = await Notification.findOne({ userId: coord._id, type: 'missed_streak' }).lean()
  ok(String(note?.payload?.studentId) === String(s3._id) && /Student Three/.test(note?.body || ''), 'the note names the student and links to them')
  await call(uA, 'POST', `/schedule/sessions/${m4._id}/missed`, {})
  ok(await Notification.countDocuments({ type: 'missed_streak' }) === 2, 'a fourth miss sends nothing more (once per streak)')

  r = await call(uA, 'POST', `/schedule/sessions/${held._id}/complete`, { attendance: 'on_time' })
  ok(r.status === 200, 'a class is held', String(r.status))
  st = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  ok(st?.missedStreak?.count === 0 && !st?.missedStreak?.alertedAt, 'holding a class resets the streak', JSON.stringify(st?.missedStreak))
  for (const m of [m5, m6, m7]) await call(uA, 'POST', `/schedule/sessions/${m._id}/missed`, {})
  ok(await Notification.countDocuments({ userId: coord._id, type: 'missed_streak' }) === 2, 'a new streak alerts again')

  // Oversight re-labels the last one as the tutor's absence → the streak drops below the threshold.
  const qci = await mkUser('qci', 'qci')
  r = await call(qci, 'PATCH', `/schedule/sessions/${m7._id}/status`, { status: 'missed', missedReason: 'tutor_absent' })
  st = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  const m7After = await get(m7)
  ok(m7After.missedReason === 'tutor_absent' && m7After.attendance === '', 'oversight can say a class was the tutor\'s absence', `${r.status} ${JSON.stringify(m7After).slice(0, 120)}`)
  ok(st?.missedStreak?.count === 2, 're-labelling shortens the streak', JSON.stringify(st?.missedStreak))
  // The tutor re-marks one of the student's absences as their own: the streak and the risk move back too.
  const riskBefore = (await StudentLessonState.findOne({ studentId: s3._id }).lean())?.risk?.computedAt
  r = await call(uA, 'POST', `/schedule/sessions/${m6._id}/missed`, { reason: 'tutor_absent' })
  st = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  ok(r.status === 200 && st?.missedStreak?.count === 1, "re-marking a student absence as the tutor's shortens the streak", JSON.stringify(st?.missedStreak))
  ok(st?.risk?.computedAt && (!riskBefore || new Date(st.risk.computedAt) > new Date(riskBefore)), '…and needs attention is worked out again')

  console.log('\nAttendance leaves excused misses out')
  r = await call(stUser, 'GET', '/schedule/my-attendance')
  // s1: due (not_started), tutorAway (tutor_absent), tAbs (tutor_absent), byClassroom (student), completed, bogus (completed)
  ok(r.status === 200 && r.data.excused === 3 && r.data.missed === 1 && r.data.present === 2, 'my-attendance: 3 excused, 1 missed, 2 present', JSON.stringify(r.data && { ...r.data, recent: undefined }))
  ok(r.data?.recent?.some(x => x.missedReason === 'not_started'), 'recent rows carry the reason')
  r = await call(admin, 'GET', `/student-progress/${s1._id}`)
  const stats = r.data?.summary
  ok(r.status === 200 && stats?.absences === 1 && stats?.excusedAbsences === 3, 'staff progress view: missed counts only the student\'s absences', `${r.status} ${JSON.stringify(stats)}`)

  r = await call(admin, 'PUT', '/lessons/settings', { missed: { jobEnabled: false } })
  ok(r.status === 200 && r.data.missed?.jobEnabled === false, 'it can be switched off again')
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
