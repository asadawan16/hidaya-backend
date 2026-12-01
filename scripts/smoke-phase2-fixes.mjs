// Smoke test for the Phase 2 Stage 0 fixes (PHASE-2-IMPLEMENTATION-PLAN.md).
//
// Covers:
//   0.1 lesson_log_required + class_auto_completed are valid notification types,
//       and the auto-complete job really delivers both
//   0.2 logging a class twice updates its one lesson instead of adding another;
//       a tutor can complete / mark missed only their own class, oversight any
//   0.3 the late join time is read as Pakistan time (a bare datetime-local value
//       or an ISO instant), including a class that runs past midnight
//   0.4 completing a class with no lesson leaves it on the tutor's "log your
//       lesson" list until the lesson is logged
//   0.5 session generation skips students who have left or are on leave that day
//
// Runs against a THROWAWAY database (dbName hidaya_phase2_fixes_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-phase2-fixes.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import ClassSlot from '../models/ClassSlot.js'
import ClassSession from '../models/ClassSession.js'
import LessonEntry from '../models/LessonEntry.js'
import Notification from '../models/Notification.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import {
  generateSessionsForDay, currentShiftDate, autoCompleteOverrunSessions, isAwayOn,
} from '../controllers/portalScheduleController.js'
import portalScheduleRoutes from '../routes/portalScheduleRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_phase2_fixes_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
// Hard stop: everything below writes, and the finally block DROPS the database.
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase() // leftovers from an aborted run

const app = express()
app.use(express.json())
app.use('/api/portal/schedule', portalScheduleRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api/portal/schedule`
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

const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const dowOf = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay()
const at = (iso) => new Date(`${iso}T00:00:00.000Z`)

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
  const superAdmin = await mkUser('super', 'super_admin')
  const admin = await mkUser('admin', 'admin')
  const uA = await mkUser('tutora', 'tutor')
  const uB = await mkUser('tutorb', 'tutor')
  const tA = await TutorProfile.create({ tutorId: 'T-A', userId: uA._id, name: 'Tutor A' })
  const tB = await TutorProfile.create({ tutorId: 'T-B', userId: uB._id, name: 'Tutor B' })
  uA.linkedTutorId = tA._id; await uA.save()
  // Tutor B has only the TutorProfile.userId link (older accounts) — must still count as B.
  const student = await Student.create({ name: 'Student One', rollNo: 'HID-S1', status: 'active' })

  const yesterday = addDays(currentShiftDate(), -1)
  const sess = (extra) => ClassSession.create({
    studentId: student._id, tutorId: tA._id, date: at(yesterday),
    scheduledStart: '21:00', scheduledEnd: '21:30', status: 'scheduled', ...extra,
  })

  console.log('\n0.1 Notification types')
  for (const type of ['lesson_log_required', 'class_auto_completed']) {
    let valid = true
    try { await new Notification({ userId: uA._id, type, title: 't' }).validate() } catch { valid = false }
    ok(valid, `${type} is in the Notification enum`)
  }
  const stuck = await sess({ status: 'started', tutorStartedAt: new Date(Date.now() - 90 * 60000) })
  const closed = await autoCompleteOverrunSessions()
  ok(closed === 1, 'auto-complete closed the over-running class', String(closed))
  ok(await Notification.countDocuments({ userId: uA._id, type: 'lesson_log_required' }) === 1, 'tutor got lesson_log_required')
  ok(await Notification.countDocuments({ userId: superAdmin._id, type: 'class_auto_completed' }) === 1, 'super admin got class_auto_completed')
  const stuckAfter = await ClassSession.findById(stuck._id).lean()
  ok(stuckAfter.status === 'completed' && stuckAfter.needsLessonLog, 'auto-completed class waits for its lesson')

  console.log('\n0.2 One lesson per class, own classes only')
  const s1 = await sess()
  const item = (ayah) => [{ curriculumItemId: new mongoose.Types.ObjectId(), ayah }]
  let r = await call(uB, 'POST', `/sessions/${s1._id}/complete`, { attendance: 'on_time', lesson: { items: item('1:1-7') } })
  ok(r.status === 403, "tutor B can't complete tutor A's class", String(r.status))
  r = await call(uB, 'POST', `/sessions/${s1._id}/missed`, {})
  ok(r.status === 403, "tutor B can't mark tutor A's class missed", String(r.status))
  r = await call(uA, 'POST', `/sessions/${s1._id}/complete`, { attendance: 'on_time', lesson: { items: item('1:1-7') } })
  ok(r.status === 200, 'tutor A completes their own class', String(r.status))
  const firstEnded = (await ClassSession.findById(s1._id).lean()).autoEndedAt
  r = await call(uA, 'POST', `/sessions/${s1._id}/complete`, { attendance: 'on_time', lesson: { items: item('2:1-5'), notes: 'again' } })
  ok(r.status === 200, 'logging it a second time succeeds')
  let entries = await LessonEntry.find({ sessionId: s1._id }).lean()
  ok(entries.length === 1, 'still exactly one lesson for the class', String(entries.length))
  ok(entries[0]?.items?.[0]?.ayah === '2:1-5' && entries[0]?.notes === 'again', 'the one lesson holds the second log')
  const s1After = await ClassSession.findById(s1._id).lean()
  ok(String(s1After.lessonEntryId) === String(entries[0]?._id), 'session points at that lesson')
  ok(+s1After.autoEndedAt === +firstEnded, 'logging again keeps the first completion time')
  // An old duplicate made before the fix (session not pointing at it) is reused, not added to.
  const s2 = await sess()
  await LessonEntry.create({ sessionId: s2._id, studentId: student._id, tutorId: tA._id, date: at(yesterday), items: item('3:1') })
  await call(uA, 'POST', `/sessions/${s2._id}/complete`, { attendance: 'late', lesson: { items: item('3:2') } })
  entries = await LessonEntry.find({ sessionId: s2._id }).lean()
  ok(entries.length === 1 && entries[0].items[0].ayah === '3:2', 'an orphan lesson for the class is updated, not duplicated')
  const sB = await sess({ tutorId: tB._id })
  r = await call(uB, 'POST', `/sessions/${sB._id}/complete`, { attendance: 'on_time', lesson: { items: item('1:1') } })
  ok(r.status === 200, 'tutor linked only by TutorProfile.userId completes their own class', String(r.status))
  const s3 = await sess()
  r = await call(admin, 'POST', `/sessions/${s3._id}/complete`, { attendance: 'on_time', lesson: { items: item('1:1') } })
  ok(r.status === 200, 'admin (lesson.approve) can log any class', String(r.status))

  console.log('\n0.3 Late join time is Pakistan time')
  const s4 = await sess()
  await call(uA, 'POST', `/sessions/${s4._id}/complete`, { attendance: 'late', actualStudentJoinTime: `${yesterday}T21:10` })
  let x = await ClassSession.findById(s4._id).lean()
  ok(x.computedDuration === 20, 'bare 21:10 for a 21:00–21:30 class → 20 min', String(x.computedDuration))
  ok(x.actualStudentJoinTime?.toISOString() === `${yesterday}T16:10:00.000Z`, 'join stored as 16:10 UTC', x.actualStudentJoinTime?.toISOString())
  const s5 = await sess()
  await call(uA, 'POST', `/sessions/${s5._id}/complete`, { attendance: 'late', actualStudentJoinTime: `${yesterday}T16:05:00.000Z` })
  x = await ClassSession.findById(s5._id).lean()
  ok(x.computedDuration === 25, 'ISO instant 16:05Z → 25 min', String(x.computedDuration))
  const s6 = await sess({ scheduledStart: '23:50', scheduledEnd: '00:20' })
  await call(uA, 'POST', `/sessions/${s6._id}/complete`, { attendance: 'late', actualStudentJoinTime: `${addDays(yesterday, 1)}T00:05` })
  x = await ClassSession.findById(s6._id).lean()
  ok(x.computedDuration === 15, 'class over midnight 23:50–00:20, joined 00:05 → 15 min', String(x.computedDuration))

  console.log('\n0.4 Completed without a lesson keeps asking for it')
  const s7 = await sess()
  r = await call(uA, 'POST', `/sessions/${s7._id}/complete`, { attendance: 'on_time' })
  x = await ClassSession.findById(s7._id).lean()
  ok(r.status === 200 && x.needsLessonLog === true, 'the follow-up "Yes" flags the lesson as needed')
  r = await call(uA, 'GET', '/my-unlogged')
  ok(r.status === 200 && r.data.some(s => String(s._id) === String(s7._id)), "it's on the tutor's unlogged list", String(r.status))
  await call(uA, 'POST', `/sessions/${s7._id}/complete`, { attendance: 'on_time', lesson: { items: item('4:1') } })
  x = await ClassSession.findById(s7._id).lean()
  ok(x.needsLessonLog === false && x.lessonEntryId, 'logging the lesson clears it')
  await call(uA, 'POST', `/sessions/${s7._id}/complete`, { attendance: 'on_time' })
  x = await ClassSession.findById(s7._id).lean()
  ok(x.needsLessonLog === false, 'completing again without a lesson does not re-flag a logged class')

  console.log('\n1.1b The lesson form keeps attendance it did not change')
  const s8 = await sess({ status: 'started', attendance: 'late' }) // set by the classroom during the call
  await call(uA, 'POST', `/sessions/${s8._id}/complete`, { attendance: 'on_time', attendanceTouched: false, lesson: { items: item('5:1') } })
  ok((await ClassSession.findById(s8._id).lean()).attendance === 'late', 'untouched form → the recorded "late" stays')
  await call(uA, 'POST', `/sessions/${s8._id}/complete`, { attendance: 'no_show', attendanceTouched: true })
  ok((await ClassSession.findById(s8._id).lean()).attendance === 'no_show', 'a tutor who picks a value on purpose changes it')
  const s9 = await sess()
  await call(uA, 'POST', `/sessions/${s9._id}/complete`, { attendance: 'on_time', attendanceTouched: false })
  ok((await ClassSession.findById(s9._id).lean()).attendance === 'on_time', 'nothing recorded yet → the form value is used')

  console.log('\n0.5 Session generation skips students who are away')
  const day = addDays(currentShiftDate(), 3)
  const dow = dowOf(day)
  const mk = (n, extra) => Student.create({ name: n, rollNo: `HID-${n}`, status: 'active', ...extra })
  const active = await mk('active')
  const left = await mk('left', { status: 'left' })
  const onLeave = await mk('onleave', { status: 'leave', leaveStartDate: at(addDays(day, -2)), expectedResumeDate: at(addDays(day, 5)) })
  const openLeave = await mk('openleave', { status: 'leave' })
  const backAlready = await mk('back', { status: 'leave', leaveStartDate: at(addDays(day, -9)), expectedResumeDate: at(day) })
  const laterLeave = await mk('later', { status: 'leave', leaveStartDate: at(addDays(day, 1)) })
  for (const st of [active, left, onLeave, openLeave, backAlready, laterLeave]) {
    await ClassSlot.create({ studentId: st._id, tutorId: tA._id, dayOfWeek: dow, startTime: '21:00' })
  }
  await generateSessionsForDay(day)
  const has = async (st) => (await ClassSession.countDocuments({ studentId: st._id, date: at(day) })) === 1
  ok(await has(active), 'active student gets a class')
  ok(!(await has(left)), 'left student gets none')
  ok(!(await has(onLeave)), 'student on leave that day gets none')
  ok(!(await has(openLeave)), 'student on open-ended leave gets none')
  ok(await has(backAlready), 'student whose resume date is that day gets a class')
  ok(await has(laterLeave), 'student whose leave starts later gets a class')
  ok(isAwayOn({ status: 'active' }, day) === false && isAwayOn(null, day) === false, 'isAwayOn: active / missing student is not away')
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  server.close()
  if (mongoose.connection.name === SMOKE_DB) await mongoose.connection.dropDatabase().catch(e => console.error('drop failed:', e.message))
  await mongoose.disconnect()
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
