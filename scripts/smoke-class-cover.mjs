// Smoke test for cover classes (services/classCover.js): give ONE class to
// another tutor, the cover tutor's OK, give it back, and the log.
//
// Covers:
//   - schedule.cover is required to see options / change a class; tutors can't
//   - cover options list the free tutors first and flag a tutor with a clash
//   - a clash is refused (409 tutor_busy) unless forced; a reason is required
//   - the class moves to the cover tutor, the regular tutor is kept, the slot is
//     untouched, notifications go to both tutors, an open classroom call follows
//   - only the cover tutor can acknowledge; the person who assigned it is told;
//     a second OK changes nothing
//   - cover → another cover → give back keeps the whole history; the OK resets
//   - started classes can't be covered; two changes at once: only one wins
//   - the generic schedule edit records the change too; the log and day views
//   - on Meet the cover tutor gets the student's link, not their own room
//
// Runs against a THROWAWAY database (dbName hidaya_cover_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-class-cover.mjs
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
import ClassCall from '../models/ClassCall.js'
import Notification from '../models/Notification.js'
import Log from '../models/Log.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'
import portalScheduleRoutes from '../routes/portalScheduleRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_cover_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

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
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const at = (iso) => new Date(`${iso}T00:00:00.000Z`)
const notes = (u, type) => Notification.find({ userId: u._id, ...(type ? { type } : {}) }).sort({ createdAt: 1 }).lean()

try {
  const officeRole = await Role.create({ key: 'hqcm', name: 'Head QCM', permissions: ['schedule.cover'] })
  const managerRole = await Role.create({ key: 'coordinator', name: 'Coordinator', permissions: ['schedule.read', 'schedule.manage'] })
  const tutorRole = await Role.create({ key: 'tutor', name: 'Tutor', permissions: ['schedule.read', 'lesson.log'] })

  const office = await User.create({ email: 'hqcm@x.test', password: 'x'.repeat(12), displayName: 'Head QCM', roles: [officeRole._id], status: 'active' })
  const manager = await User.create({ email: 'coord@x.test', password: 'x'.repeat(12), displayName: 'Coord', roles: [managerRole._id], status: 'active' })
  const mkTutor = async (code, name, meetLink = '') => {
    const u = await User.create({ email: `${code}@x.test`, password: 'x'.repeat(12), displayName: name, roles: [tutorRole._id], status: 'active' })
    const t = await TutorProfile.create({ tutorId: code, userId: u._id, name, meetLink })
    u.linkedTutorId = t._id; await u.save()
    return { u, t }
  }
  const A = await mkTutor('T01', 'Regular Ali', 'https://meet.google.com/aaa-regular')
  const B = await mkTutor('T02', 'Cover Bilal', 'https://meet.google.com/bbb-cover')
  const C = await mkTutor('T03', 'Busy Chand')
  const D = await mkTutor('T04', 'Idle Dawood')

  const stuX = await Student.create({ name: 'Ahmed Khan', rollNo: 'HID100' })
  const stuY = await Student.create({ name: 'Yusuf', rollNo: 'HID101' })
  // Tomorrow's shift, so the class is always still to come.
  const day = addDays(currentShiftDate(), 1)
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay()
  const slot = await ClassSlot.create({ studentId: stuX._id, tutorId: A.t._id, dayOfWeek: dow, startTime: '21:00', meetLink: 'https://meet.google.com/slot-link' })
  const s1 = await ClassSession.create({ slotId: slot._id, studentId: stuX._id, tutorId: A.t._id, date: at(day), scheduledStart: '21:00', scheduledEnd: '21:30' })
  await ClassSession.create({ studentId: stuY._id, tutorId: C.t._id, date: at(day), scheduledStart: '21:15', scheduledEnd: '21:45' })
  const call0 = await ClassCall.create({ sessionId: s1._id, studentId: stuX._id, tutorId: A.t._id, roomName: `smoke-${s1._id}` })

  console.log('\nPermissions')
  let r = await call(A.u, 'GET', `/sessions/${s1._id}/cover-options`)
  ok(r.status === 403, 'a tutor cannot open cover options', r.status)
  r = await call(A.u, 'POST', `/sessions/${s1._id}/cover`, { tutorId: B.t._id, reason: 'tutor_absent' })
  ok(r.status === 403, 'a tutor cannot change the tutor', r.status)
  r = await call(A.u, 'GET', '/cover/log')
  ok(r.status === 403, 'a tutor cannot read the cover log', r.status)

  console.log('\nCover options')
  r = await call(office, 'GET', `/sessions/${s1._id}/cover-options`)
  ok(r.status === 200, 'schedule.cover opens the options', r.status)
  const rows = r.data?.tutors || []
  const row = (t) => rows.find(x => x._id === String(t.t._id))
  ok(row(A)?.isCurrent && row(A)?.isRegular, 'the regular tutor is marked current + regular')
  ok(row(C) && row(C).free === false && row(C).clashes.length === 1, 'the tutor with a class at 21:15 is flagged busy', JSON.stringify(row(C)))
  ok(row(B)?.free && row(D)?.free, 'free tutors are free')
  ok(rows[rows.length - 1]?._id === String(A.t._id), 'the current tutor is listed last')
  ok(rows.findIndex(x => x._id === String(C.t._id)) > rows.findIndex(x => x._id === String(B.t._id)), 'free tutors come before busy ones')
  ok(r.data?.session?.join?.method === 'meet' && r.data.session.join.meetLink === 'https://meet.google.com/slot-link', 'on Meet the class uses the student\'s link', JSON.stringify(r.data?.session?.join))

  console.log('\nAssigning a cover')
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: C.t._id, reason: 'tutor_absent' })
  ok(r.status === 409 && r.data?.code === 'tutor_busy' && r.data?.clashes?.length === 1, 'a busy tutor is refused with the clash', JSON.stringify(r.data))
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: B.t._id })
  ok(r.status === 400, 'a reason is required', r.status)
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: B.t._id, reason: 'other' })
  ok(r.status === 400, '"Other" needs a note', r.status)
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: A.t._id, reason: 'tutor_absent' })
  ok(r.status === 400 && r.data?.code === 'same_tutor', 'the current tutor cannot be chosen again', JSON.stringify(r.data))
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: B.t._id, reason: 'tutor_sick', note: 'Called in sick at 8' })
  ok(r.status === 200 && r.data?.cover?.covered && r.data.cover.acknowledged === false, 'the cover is saved, not yet acknowledged', JSON.stringify(r.data?.cover))
  let s = await ClassSession.findById(s1._id).lean()
  ok(String(s.tutorId) === String(B.t._id), 'the class is now the cover tutor\'s')
  ok(String(s.originalTutorId) === String(A.t._id), 'the regular tutor is kept')
  ok(s.cover?.reason === 'tutor_sick' && s.cover?.note === 'Called in sick at 8' && s.cover?.byName === 'Head QCM', 'reason, note and who decided are recorded')
  ok(s.tutorChanges?.length === 1 && s.tutorChanges[0].kind === 'cover', 'one history entry')
  ok(String((await ClassSlot.findById(slot._id).lean()).tutorId) === String(A.t._id), 'the recurring slot is untouched')
  ok(String((await ClassCall.findById(call0._id).lean()).tutorId) === String(B.t._id), 'an open classroom call follows the new tutor')
  ok((await notes(B.u, 'class_cover')).length === 1, 'the cover tutor is notified')
  ok((await notes(A.u, 'class_cover')).length === 1, 'the regular tutor is notified')
  ok(r.data?.join?.meetLink === 'https://meet.google.com/slot-link', 'the cover tutor gets the student\'s link, not their own room')
  ok(await Log.exists({ action: 'class_cover_assigned', category: 'schedule' }), 'the activity log has the cover')

  console.log('\nAcknowledging')
  r = await call(B.u, 'GET', '/cover/mine')
  ok(r.status === 200 && r.data?.sessions?.length === 1 && r.data.sessions[0].cover.regularTutor?.name === 'Regular Ali', 'the cover tutor\'s pop-up list has it', JSON.stringify(r.data))
  r = await call(A.u, 'GET', '/cover/mine')
  ok(r.data?.sessions?.length === 0, 'nothing pops up for the regular tutor')
  r = await call(A.u, 'POST', `/sessions/${s1._id}/cover/acknowledge`)
  ok(r.status === 403, 'only the cover tutor can acknowledge', r.status)
  r = await call(B.u, 'POST', `/sessions/${s1._id}/cover/acknowledge`)
  ok(r.status === 200 && r.data?.cover?.acknowledged, 'the cover tutor acknowledges', JSON.stringify(r.data?.cover))
  ok((await notes(office, 'class_cover_ack')).length === 1, 'the person who assigned it is told')
  r = await call(B.u, 'POST', `/sessions/${s1._id}/cover/acknowledge`)
  ok(r.status === 200 && (await notes(office, 'class_cover_ack')).length === 1, 'a second OK changes nothing')
  r = await call(B.u, 'GET', '/cover/mine')
  ok(r.data?.sessions?.length === 0, 'the pop-up is gone after the OK')
  s = await ClassSession.findById(s1._id).lean()
  ok(s.tutorChanges[0].ackAt, 'the OK is kept in the history too')

  console.log('\nLog and day views')
  r = await call(office, 'GET', `/cover/log?dateFrom=${day}&dateTo=${day}`)
  ok(r.status === 200 && r.data?.total === 1 && r.data.records[0].cover.acknowledged && r.data.records[0].history[0].to?.name === 'Cover Bilal', 'the log shows the cover and the OK', JSON.stringify(r.data?.records?.[0]))
  r = await call(office, 'GET', `/cover/log?ack=pending`)
  ok(r.data?.total === 0, 'nothing is waiting for an OK')
  r = await call(office, 'GET', `/cover/day?date=${day}`)
  ok(r.status === 200 && r.data?.sessions?.length === 2 && r.data.sessions.find(x => x._id === String(s1._id))?.cover?.covered, 'the day view lists the shift with the cover', JSON.stringify(r.data?.sessions?.map(x => x.cover)))

  console.log('\nCover to another tutor, then give back')
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: C.t._id, reason: 'tutor_absent', force: true })
  ok(r.status === 200, 'a busy tutor can be chosen on purpose (force)', r.status)
  s = await ClassSession.findById(s1._id).lean()
  ok(String(s.originalTutorId) === String(A.t._id) && !s.cover?.ackAt, 'still the regular tutor on record; the new cover needs its own OK')
  ok((await notes(B.u, 'class_cover')).length === 2, 'the previous cover tutor is told it was taken off them')
  ok((await notes(A.u, 'class_cover')).length === 1, 'the regular tutor is not told twice')
  r = await call(office, 'GET', `/cover/log?ack=pending`)
  ok(r.data?.total === 1, 'the log shows it waiting for an OK')
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: A.t._id })
  ok(r.status === 200 && r.data?.cover?.covered === false, 'giving it back needs no reason', JSON.stringify(r.data))
  s = await ClassSession.findById(s1._id).lean()
  ok(String(s.tutorId) === String(A.t._id) && !s.originalTutorId && !s.cover?.at, 'back with the regular tutor, cover cleared')
  ok(s.tutorChanges.length === 3 && s.tutorChanges[2].kind === 'given_back', 'the whole history is kept', JSON.stringify(s.tutorChanges.map(c => c.kind)))
  r = await call(office, 'GET', `/cover/log?tutorId=${B.t._id}`)
  ok(r.data?.total === 1, 'the log still finds the class by the earlier cover tutor')

  console.log('\nRules')
  r = await Promise.all([
    call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: B.t._id, reason: 'tutor_absent' }),
    call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: D.t._id, reason: 'tutor_absent' }),
  ])
  ok(r.filter(x => x.status === 200).length === 1 && r.filter(x => x.status === 409).length === 1, 'two changes at once: only one wins', r.map(x => x.status).join(','))
  await ClassSession.updateOne({ _id: s1._id }, { $set: { status: 'started' } })
  r = await call(office, 'POST', `/sessions/${s1._id}/cover`, { tutorId: A.t._id })
  ok(r.status === 409 && r.data?.code === 'not_scheduled', 'a started class cannot be changed', JSON.stringify(r.data))
  await ClassSession.updateOne({ _id: s1._id }, { $set: { status: 'scheduled' } })

  console.log('\nGeneric schedule edit')
  s = await ClassSession.findById(s1._id).lean()
  const before = s.tutorChanges.length
  r = await call(manager, 'PATCH', `/sessions/${s1._id}`, { tutorId: String(D.t._id) })
  ok(r.status === 200, 'the board edit still works', r.status)
  s = await ClassSession.findById(s1._id).lean()
  ok(s.tutorChanges.length === before + 1 && s.tutorChanges.at(-1).kind === 'edit', 'and is recorded on the class')
  ok(await Log.exists({ action: 'session_tutor_changed' }), 'and in the activity log')
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  server.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
