// A TEST tutor + TEST student for trying the video classroom on a live database,
// and the way to remove every trace of them afterwards.
//
//   node scripts/classroom-test-pair.mjs            dry run: says what it would do
//   node scripts/classroom-test-pair.mjs --apply    creates (or reuses) the pair, adds the
//                                                   tutor to the classroom pilot, and books
//                                                   six 30-minute classes, one an hour,
//                                                   the first starting in 5 minutes
//   node scripts/classroom-test-pair.mjs --now      one more class, starting in 3 minutes
//   node scripts/classroom-test-pair.mjs --remove   deletes the pair and everything they made
//                                                   (classes, calls, transcripts, lessons,
//                                                   notifications…) and takes the tutor
//                                                   off the pilot
//
// Everything is marked: tutor ID TEST-T1, roll number TEST-S1, emails @test.hidaya,
// names starting "TEST". The student's fee is 0, so they never appear on the Fee Tracker.
// It never switches the classroom on or changes the rollout — do that on Live Classroom →
// Settings. Uses MONGODB_URI; the host is printed first.
import 'dotenv/config'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import TutorProfile from '../models/TutorProfile.js'
import Student from '../models/Student.js'
import StudentClassLink from '../models/StudentClassLink.js'
import StudentStatusHistory from '../models/StudentStatusHistory.js'
import ClassSession from '../models/ClassSession.js'
import ClassCall from '../models/ClassCall.js'
import ClassTranscriptLine from '../models/ClassTranscriptLine.js'
import ClassroomSettings from '../models/ClassroomSettings.js'
import LessonEntry from '../models/LessonEntry.js'
import StudentLessonState from '../models/StudentLessonState.js'
import ReviseItem from '../models/ReviseItem.js'
import RevisionItem from '../models/RevisionItem.js'
import TutorAttendance from '../models/TutorAttendance.js'
import Notification from '../models/Notification.js'
import Assessment from '../models/Assessment.js'
import LearningAttempt from '../models/LearningAttempt.js'
import ParentReport from '../models/ParentReport.js'

const args = new Set(process.argv.slice(2))
const APPLY = args.has('--apply'), NOW = args.has('--now'), REMOVE = args.has('--remove')
const TUTOR = { code: 'TEST-T1', name: 'TEST Tutor (classroom)', email: 'tutor@test.hidaya' }
const STUDENT = { roll: 'TEST-S1', name: 'TEST Student (classroom)', email: 'student@test.hidaya' }
const PASSWORD = 'Test@Hidaya123'
const PK = 5 * 3600_000
const hhmm = (ms) => new Date(ms + PK).toISOString().slice(11, 16)
const pkDay = (ms) => new Date(new Date(ms + PK).toISOString().slice(0, 10) + 'T00:00:00Z')
// The next start on a 5-minute mark at least `lead` minutes away.
const nextStart = (lead) => { const t = Date.now() + lead * 60_000; return Math.ceil(t / 300_000) * 300_000 }

await mongoose.connect(process.env.MONGODB_URI)
const { host, name: db } = mongoose.connection
console.log(`Database: ${host}/${db}${APPLY || NOW || REMOVE ? '' : '  (dry run — add --apply, --now or --remove)'}`)

const tutorProfile = await TutorProfile.findOne({ tutorId: TUTOR.code })
const student = await Student.findOne({ rollNo: STUDENT.roll })
const tutorUser = await User.findOne({ email: TUTOR.email })
const studentUser = await User.findOne({ email: STUDENT.email })

async function bookClass(startMs, minutes = 30) {
  const s = await ClassSession.create({
    tutorId: tutorProfile._id, studentId: student._id, date: pkDay(startMs),
    scheduledStart: hhmm(startMs), scheduledEnd: hhmm(startMs + minutes * 60_000), status: 'scheduled', notes: 'TEST classroom class',
  })
  console.log(`  class ${hhmm(startMs)}–${hhmm(startMs + minutes * 60_000)} PKT  (session ${s._id})`)
}

if (REMOVE) {
  const tid = tutorProfile?._id, sid = student?._id
  const userIds = [tutorUser?._id, studentUser?._id].filter(Boolean)
  const sessions = await ClassSession.find({ $or: [{ tutorId: tid || null }, { studentId: sid || null }] }).select('_id').lean()
  const sessionIds = sessions.map(s => s._id)
  const calls = await ClassCall.find({ sessionId: { $in: sessionIds } }).select('_id').lean()
  const r = {
    transcriptLines: (await ClassTranscriptLine.deleteMany({ callId: { $in: calls.map(c => c._id) } })).deletedCount,
    calls: (await ClassCall.deleteMany({ sessionId: { $in: sessionIds } })).deletedCount,
    sessions: (await ClassSession.deleteMany({ _id: { $in: sessionIds } })).deletedCount,
    lessons: sid ? (await LessonEntry.deleteMany({ studentId: sid })).deletedCount : 0,
    lessonState: sid ? (await StudentLessonState.deleteMany({ studentId: sid })).deletedCount : 0,
    revise: sid ? (await ReviseItem.deleteMany({ studentId: sid })).deletedCount + (await RevisionItem.deleteMany({ studentId: sid })).deletedCount : 0,
    exams: sid ? (await Assessment.deleteMany({ studentId: sid })).deletedCount : 0,
    learning: sid ? (await LearningAttempt.deleteMany({ studentId: sid })).deletedCount : 0,
    parentReports: sid ? (await ParentReport.deleteMany({ studentId: sid })).deletedCount : 0,
    statusHistory: sid ? (await StudentStatusHistory.deleteMany({ studentId: sid })).deletedCount : 0,
    classLink: sid ? (await StudentClassLink.deleteMany({ student: sid })).deletedCount : 0,
    checkIns: tid ? (await TutorAttendance.deleteMany({ tutorId: tid })).deletedCount : 0,
    notifications: userIds.length ? (await Notification.deleteMany({ $or: [{ userId: { $in: userIds } }, { recipient: { $in: userIds } }] })).deletedCount : 0,
    pilot: tid ? (await ClassroomSettings.updateMany({}, { $pull: { pilotTutorIds: tid } })).modifiedCount : 0,
    users: (await User.deleteMany({ email: { $in: [TUTOR.email, STUDENT.email] } })).deletedCount,
    tutor: (await TutorProfile.deleteMany({ tutorId: TUTOR.code })).deletedCount,
    student: (await Student.deleteMany({ rollNo: STUDENT.roll })).deletedCount,
  }
  console.log('Removed:', JSON.stringify(r))
  await mongoose.disconnect()
  process.exit(0)
}

if (NOW) {
  if (!tutorProfile || !student) { console.log('No test pair yet — run with --apply first.'); process.exit(1) }
  // Never two test classes at once: reuse one that starts within the next 40 minutes.
  const start = nextStart(3)
  const soon = (await ClassSession.find({ tutorId: tutorProfile._id, status: 'scheduled', date: { $gte: pkDay(Date.now()) } }).lean())
    .find(s => { const t = Date.parse(`${s.date.toISOString().slice(0, 10)}T${s.scheduledStart}:00+05:00`); return t >= Date.now() - 5 * 60_000 && t <= start + 40 * 60_000 })
  if (soon) console.log(`  A test class already starts at ${soon.scheduledStart} PKT (session ${soon._id}) — use that one.`)
  else await bookClass(start)
  await mongoose.disconnect()
  process.exit(0)
}

console.log(`Tutor:   ${tutorProfile ? 'exists' : 'will be created'}  ${TUTOR.name} (${TUTOR.code}), login ${TUTOR.email}`)
console.log(`Student: ${student ? 'exists' : 'will be created'}  ${STUDENT.name} (${STUDENT.roll}), login ${STUDENT.email}`)
const settings = await ClassroomSettings.getSettings()
console.log(`Classroom: ${settings.enabled ? 'on' : 'OFF'}, rollout ${settings.rollout}, pilot tutors ${(settings.pilotTutorIds || []).length}`)
if (settings.rollout === 'all') console.log('  WARNING: rollout is "everyone" — every tutor already uses the classroom.')
if (!APPLY) { await mongoose.disconnect(); process.exit(0) }

const roleOf = async (key) => { const r = await Role.findOne({ key }); if (!r) throw new Error(`No ${key} role`); return r }
let tp = tutorProfile, st = student
let tu = tutorUser
if (!tu) tu = await User.create({ email: TUTOR.email, password: PASSWORD, displayName: TUTOR.name, roles: [(await roleOf('tutor'))._id], status: 'active' })
if (!tp) tp = await TutorProfile.create({ userId: tu._id, tutorId: TUTOR.code, name: TUTOR.name, status: 'active', notes: 'TEST account for the video classroom — remove with scripts/classroom-test-pair.mjs --remove' })
if (!tu.linkedTutorId) { tu.linkedTutorId = tp._id; await tu.save() }
if (!st) {
  st = await Student.create({ name: STUDENT.name, rollNo: STUDENT.roll, status: 'active', joiningDate: new Date(), timezone: 'Asia/Karachi', country: 'Pakistan',
    billing: { fee: 0, amount: 0, currency: 'PKR' }, notes: 'TEST student for the video classroom — remove with scripts/classroom-test-pair.mjs --remove' })
  await StudentStatusHistory.create({ studentId: st._id, status: 'active', effectiveDate: new Date(), comment: 'TEST student (classroom)' })
}
let su = studentUser
if (!su) su = await User.create({ email: STUDENT.email, password: PASSWORD, displayName: STUDENT.name, roles: [(await roleOf('student'))._id], status: 'active', linkedStudentId: st._id })
if (!(await StudentClassLink.findOne({ student: st._id }))) {
  await StudentClassLink.create({ student: st._id, studentName: st.name, rollNo: st.rollNo, token: 'test-s1', url: 'https://meet.google.com/', label: 'TEST classroom', tutorName: tp.name })
}
await ClassroomSettings.updateMany({}, { $addToSet: { pilotTutorIds: tp._id } })

const first = nextStart(5)
console.log('Classes booked (30 min each):')
for (let k = 0; k < 6; k++) {
  const s = await ClassSession.create({
    tutorId: tp._id, studentId: st._id, date: pkDay(first + k * 3600_000),
    scheduledStart: hhmm(first + k * 3600_000), scheduledEnd: hhmm(first + k * 3600_000 + 30 * 60_000), status: 'scheduled', notes: 'TEST classroom class',
  })
  console.log(`  ${hhmm(first + k * 3600_000)}–${hhmm(first + k * 3600_000 + 30 * 60_000)} PKT  (session ${s._id})`)
}
const after = await ClassroomSettings.getSettings()
console.log(`\nDone. The test tutor is on the classroom pilot (${(after.pilotTutorIds || []).length} pilot tutor(s)). Classroom is ${after.enabled ? 'ON' : 'OFF — switch it on in Live Classroom → Settings'}.`)
console.log(`Tutor login:   ${TUTOR.email} / ${PASSWORD}`)
console.log(`Student login: ${STUDENT.email} / ${PASSWORD}`)
console.log(`Student class page (no login): <site>/my-class/test-s1`)
await mongoose.disconnect()
