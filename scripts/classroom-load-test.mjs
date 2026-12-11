// TEST tutors and students for a load test of the video classroom on a live
// database (Dec 2026: the client wants to see the video server with several
// classes at once), and the way to remove every trace of them afterwards.
//
//   node scripts/classroom-load-test.mjs                          dry run
//   node scripts/classroom-load-test.mjs --apply --start 15:00    creates (or reuses) 8 tutors with
//        3 students each, puts the tutors on the classroom pilot, and books each tutor's classes
//        back to back from --start (PKT, today's date; default: the next half hour):
//        --classes 6 (default) 30-minute classes per tutor, the students taking turns.
//        Every tutor's classes run at the same times, so 8 classes are live at once.
//   node scripts/classroom-load-test.mjs --remove                 deletes them and everything they made
//        (classes, calls, transcripts, lessons, lesson setups, revision, requests, alerts and
//        notifications about them) and takes the tutors off the pilot
//
// Everything is marked: tutor IDs TEST-L1…TEST-L8, roll numbers TEST-L11…TEST-L83, emails
// @test.hidaya, names starting "TEST". Fees are 0 (never on the Fee Tracker). The first
// student of each tutor has no lesson setup, so the first-class setup can be tried; the
// others are set up (Nazra, 5 ayahs a lesson, from Al-Fatihah). Writes the logins to
// backups/classroom-load-test.json (gitignored) for the credentials PDF.
// Uses MONGODB_URI; the host is printed first.
import 'dotenv/config'
import fs from 'fs'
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
import PortionRevision from '../models/PortionRevision.js'
import LessonPlanRequest from '../models/LessonPlanRequest.js'
import TutorAttendance from '../models/TutorAttendance.js'
import Notification from '../models/Notification.js'
import Assessment from '../models/Assessment.js'
import LearningAttempt from '../models/LearningAttempt.js'
import ParentReport from '../models/ParentReport.js'

const argv = process.argv.slice(2)
const flag = (f) => argv.includes(f)
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const APPLY = flag('--apply'), REMOVE = flag('--remove')
const TUTORS = 8, STUDENTS_EACH = 3
const CLASSES = Math.min(24, Math.max(1, Number(opt('--classes', 6)) || 6))
const PASSWORD = 'Test@Hidaya123'
const NAMES = ['Ahmad', 'Bilal', 'Daniyal', 'Faris', 'Hamza', 'Junaid', 'Kashif', 'Musa']
const KIDS = ['Ali', 'Sara', 'Zain', 'Ayesha', 'Omar', 'Hira', 'Yusuf', 'Maryam', 'Ibrahim', 'Fatima', 'Hassan', 'Noor', 'Usman', 'Amna', 'Talha', 'Zoya', 'Saad', 'Iqra', 'Hamid', 'Laiba', 'Rayan', 'Esha', 'Adeel', 'Mahnoor']
const tutorSpec = (k) => ({ code: `TEST-L${k}`, name: `TEST Ustaz ${NAMES[k - 1]}`, email: `loadtutor${k}@test.hidaya` })
const studentSpec = (k, j) => ({ roll: `TEST-L${k}${j}`, name: `TEST ${KIDS[(k - 1) * STUDENTS_EACH + j - 1]}`, email: `loadstudent${k}${j}@test.hidaya`, token: `test-l${k}${j}` })
const MARK = 'TEST load test for the video classroom — remove with scripts/classroom-load-test.mjs --remove'

const PK = 5 * 3600_000
const hhmm = (ms) => new Date(ms + PK).toISOString().slice(11, 16)
const pkDay = (ms) => new Date(new Date(ms + PK).toISOString().slice(0, 10) + 'T00:00:00Z')
function startMs() {
  const s = opt('--start', '')
  if (!s) return Math.ceil((Date.now() + 5 * 60_000) / 1_800_000) * 1_800_000
  const m = /^(\d{1,2}):(\d{2})$/.exec(s)
  if (!m) throw new Error('--start HH:MM (Pakistan time)')
  const today = new Date(Date.now() + PK).toISOString().slice(0, 10)
  return Date.parse(`${today}T${m[1].padStart(2, '0')}:${m[2]}:00+05:00`)
}

await mongoose.connect(process.env.MONGODB_URI)
const { host, name: db } = mongoose.connection
console.log(`Database: ${host}/${db}${APPLY || REMOVE ? '' : '  (dry run: add --apply [--start HH:MM] [--classes N] or --remove)'}`)

const allTutorCodes = Array.from({ length: TUTORS }, (_, i) => tutorSpec(i + 1).code)
const allRolls = Array.from({ length: TUTORS }, (_, i) => Array.from({ length: STUDENTS_EACH }, (_, j) => studentSpec(i + 1, j + 1).roll)).flat()
const allEmails = Array.from({ length: TUTORS }, (_, i) => [tutorSpec(i + 1).email, ...Array.from({ length: STUDENTS_EACH }, (_, j) => studentSpec(i + 1, j + 1).email)]).flat()

if (REMOVE) {
  const tutors = await TutorProfile.find({ tutorId: { $in: allTutorCodes } }).select('_id').lean()
  const students = await Student.find({ rollNo: { $in: allRolls } }).select('_id').lean()
  const users = await User.find({ email: { $in: allEmails } }).select('_id').lean()
  const tids = tutors.map(t => t._id), sids = students.map(s => s._id), uids = users.map(u => u._id)
  const sessions = await ClassSession.find({ $or: [{ tutorId: { $in: tids } }, { studentId: { $in: sids } }] }).select('_id').lean()
  const sessionIds = sessions.map(s => s._id)
  const calls = await ClassCall.find({ sessionId: { $in: sessionIds } }).select('_id').lean()
  const callIds = calls.map(c => c._id)
  const str = (xs) => xs.map(String)
  const r = {
    transcriptLines: (await ClassTranscriptLine.deleteMany({ callId: { $in: callIds } })).deletedCount,
    calls: (await ClassCall.deleteMany({ _id: { $in: callIds } })).deletedCount,
    sessions: (await ClassSession.deleteMany({ _id: { $in: sessionIds } })).deletedCount,
    lessons: (await LessonEntry.deleteMany({ studentId: { $in: sids } })).deletedCount,
    lessonState: (await StudentLessonState.deleteMany({ studentId: { $in: sids } })).deletedCount,
    revision: (await ReviseItem.deleteMany({ studentId: { $in: sids } })).deletedCount + (await RevisionItem.deleteMany({ studentId: { $in: sids } })).deletedCount + (await PortionRevision.deleteMany({ studentId: { $in: sids } })).deletedCount,
    planRequests: (await LessonPlanRequest.deleteMany({ studentId: { $in: sids } })).deletedCount,
    exams: (await Assessment.deleteMany({ studentId: { $in: sids } })).deletedCount,
    learning: (await LearningAttempt.deleteMany({ studentId: { $in: sids } })).deletedCount,
    parentReports: (await ParentReport.deleteMany({ studentId: { $in: sids } })).deletedCount,
    statusHistory: (await StudentStatusHistory.deleteMany({ studentId: { $in: sids } })).deletedCount,
    classLinks: (await StudentClassLink.deleteMany({ student: { $in: sids } })).deletedCount,
    checkIns: (await TutorAttendance.deleteMany({ tutorId: { $in: tids } })).deletedCount,
    // Their own notifications, and the alerts real staff got about their classes.
    notifications: (await Notification.deleteMany({
      $or: [
        { userId: { $in: uids } },
        { 'payload.sessionId': { $in: str(sessionIds) } },
        { 'payload.callId': { $in: str(callIds) } },
        { 'payload.studentId': { $in: str(sids) } },
        { 'payload.tutorId': { $in: str(tids) } },
      ],
    })).deletedCount,
    pilot: (await ClassroomSettings.updateMany({}, { $pull: { pilotTutorIds: { $in: tids } } })).modifiedCount,
    users: (await User.deleteMany({ _id: { $in: uids } })).deletedCount,
    tutors: (await TutorProfile.deleteMany({ _id: { $in: tids } })).deletedCount,
    students: (await Student.deleteMany({ _id: { $in: sids } })).deletedCount,
  }
  console.log('Removed:', JSON.stringify(r))
  await mongoose.disconnect()
  process.exit(0)
}

const first = startMs()
const settings = await ClassroomSettings.getSettings()
console.log(`Classroom: ${settings.enabled ? 'on' : 'OFF'}, rollout ${settings.rollout}, pilot tutors ${(settings.pilotTutorIds || []).length}, Meet backup ${settings.meetBackup?.on ? 'ON' : 'off'}`)
console.log(`Would create ${TUTORS} tutors × ${STUDENTS_EACH} students, ${CLASSES} back-to-back 30-minute classes each, ${hhmm(first)} to ${hhmm(first + CLASSES * 1_800_000)} PKT on ${pkDay(first).toISOString().slice(0, 10)}`)
if (!APPLY) { await mongoose.disconnect(); process.exit(0) }

const roleOf = async (key) => { const r = await Role.findOne({ key }); if (!r) throw new Error(`No ${key} role`); return r }
const tutorRole = await roleOf('tutor'), studentRole = await roleOf('student')
const out = { createdAt: new Date().toISOString(), password: PASSWORD, start: hhmm(first), date: pkDay(first).toISOString().slice(0, 10), tutors: [] }

for (let k = 1; k <= TUTORS; k++) {
  const T = tutorSpec(k)
  let tu = await User.findOne({ email: T.email })
  if (!tu) tu = await User.create({ email: T.email, password: PASSWORD, displayName: T.name, roles: [tutorRole._id], status: 'active' })
  let tp = await TutorProfile.findOne({ tutorId: T.code })
  if (!tp) tp = await TutorProfile.create({ userId: tu._id, tutorId: T.code, name: T.name, status: 'active', notes: MARK })
  if (!tu.linkedTutorId) { tu.linkedTutorId = tp._id; await tu.save() }
  await ClassroomSettings.updateMany({}, { $addToSet: { pilotTutorIds: tp._id } })

  const row = { code: T.code, name: T.name, email: T.email, students: [], classes: [] }
  const kids = []
  for (let j = 1; j <= STUDENTS_EACH; j++) {
    const S = studentSpec(k, j)
    let st = await Student.findOne({ rollNo: S.roll })
    if (!st) {
      st = await Student.create({ name: S.name, rollNo: S.roll, status: 'active', joiningDate: new Date(), timezone: 'Asia/Karachi', country: 'Pakistan', courseLabels: ['nazra'], billing: { fee: 0, amount: 0, currency: 'PKR' }, notes: MARK })
      await StudentStatusHistory.create({ studentId: st._id, status: 'active', effectiveDate: new Date(), comment: 'TEST student (load test)' })
    }
    if (!(await User.exists({ email: S.email }))) await User.create({ email: S.email, password: PASSWORD, displayName: S.name, roles: [studentRole._id], status: 'active', linkedStudentId: st._id })
    if (!(await StudentClassLink.exists({ student: st._id }))) {
      await StudentClassLink.create({ student: st._id, studentName: st.name, rollNo: st.rollNo, token: S.token, url: 'https://meet.google.com/', label: 'TEST load test', tutorName: tp.name })
    }
    // The first student of each tutor tries the first-class setup; the rest are set up already.
    if (j > 1 && !(await StudentLessonState.exists({ studentId: st._id, 'plan.setupAt': { $exists: true } }))) {
      const now = new Date()
      await StudentLessonState.updateOne({ studentId: st._id }, {
        $setOnInsert: { studentId: st._id },
        $set: { 'plan.setupAt': now, 'plan.nazra': { on: true, perLesson: 5, start: { surah: 1, ayah: 1 }, order: 'mushaf', startAt: now, updatedAt: now } },
      }, { upsert: true })
    }
    kids.push(st)
    row.students.push({ name: S.name, roll: S.roll, email: S.email, page: `/my-class/${S.token}`, setUp: j > 1 })
  }
  for (let c = 0; c < CLASSES; c++) {
    const at = first + c * 1_800_000
    const st = kids[c % kids.length]
    const exists = await ClassSession.exists({ tutorId: tp._id, date: pkDay(at), scheduledStart: hhmm(at) })
    if (!exists) {
      await ClassSession.create({ tutorId: tp._id, studentId: st._id, date: pkDay(at), scheduledStart: hhmm(at), scheduledEnd: hhmm(at + 1_800_000), status: 'scheduled', notes: 'TEST load-test class' })
    }
    row.classes.push({ start: hhmm(at), end: hhmm(at + 1_800_000), student: st.name, roll: st.rollNo })
  }
  out.tutors.push(row)
  console.log(`  ${T.code} ${T.name} (${T.email}): ${row.classes.map(c => `${c.start} ${c.roll}`).join(', ')}`)
}
fs.mkdirSync('backups', { recursive: true })
fs.writeFileSync('backups/classroom-load-test.json', JSON.stringify(out, null, 2))
const after = await ClassroomSettings.getSettings()
console.log(`\nDone. ${(after.pilotTutorIds || []).length} tutor(s) on the classroom pilot. Logins in backups/classroom-load-test.json (password ${PASSWORD}).`)
await mongoose.disconnect()
