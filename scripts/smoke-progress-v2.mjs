// Smoke test for Phase 2 A5–A7 — progress for any range, needs attention,
// weak-students / absences reports, and the Quran completion forecast.
//
// Covers:
//   A5  /student-progress/:id/summary — words new / revision, pages, repeats,
//       classes held / missed / excused by reason, quality, per teacher and per
//       day, a narrower range, and the student's own /lessons/summary (own only);
//       /:id/classes and /:id/lessons take from/to
//   A6  computeRisk reasons (mistakes rising, repeats, absences, Not good, words
//       to practise, new student); refreshRisk stores the score and tells the
//       tutor once; the first sweep is silent; /attention for staff vs tutors vs
//       students; /reports/weak-students and /reports/absences with tutor scoping
//   A7  remainingWords (incl. the Juz Amma rule), "not enough data", a forecast,
//       a target date, and the endpoints for staff and the student
//
// Runs against a THROWAWAY database (dbName hidaya_progress_v2_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-progress-v2.mjs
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
import ReviseItem from '../models/ReviseItem.js'
import Notification from '../models/Notification.js'
import StudentLessonState from '../models/StudentLessonState.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { computeRisk, ATTENTION_THRESHOLD } from '../utils/lessonRisk.js'
import { refreshRisk, runRiskSweep } from '../services/studentRisk.js'
import { remainingWords, forecastKhatm } from '../utils/lessonForecast.js'
import { TOTAL_WORDS, wordsInRange } from '../utils/quranIndex.js'
import portalStudentProgressRoutes from '../routes/portalStudentProgressRoutes.js'
import portalLessonRoutes from '../routes/portalLessonRoutes.js'
import portalReportRoutes from '../routes/portalReportRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_progress_v2_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

const app = express()
app.use(express.json())
app.use('/api/portal/student-progress', portalStudentProgressRoutes)
app.use('/api/portal/lessons', portalLessonRoutes)
app.use('/api/portal/reports', portalReportRoutes)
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

const DAY = 86400_000
const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`)
const daysAgo = (n) => new Date(today.getTime() - n * DAY)
const iso = (d) => d.toISOString().slice(0, 10)

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('admin', 'admin')
  const uA = await mkUser('tutora', 'tutor')
  const uB = await mkUser('tutorb', 'tutor')
  const tA = await TutorProfile.create({ tutorId: 'T-A', userId: uA._id, name: 'Tutor A' })
  const tB = await TutorProfile.create({ tutorId: 'T-B', userId: uB._id, name: 'Tutor B' })
  uA.linkedTutorId = tA._id; await uA.save()
  uB.linkedTutorId = tB._id; await uB.save()
  const stUser = await mkUser('student1', 'student')
  const s1 = await Student.create({ name: 'Student One', rollNo: 'HID-1', status: 'active', userId: stUser._id })
  stUser.linkedStudentId = s1._id; await stUser.save()
  const s2 = await Student.create({ name: 'Struggling Two', rollNo: 'HID-2', status: 'active' })
  const s3 = await Student.create({ name: 'Silent Three', rollNo: 'HID-3', status: 'active' })
  await ClassSlot.create({ studentId: s1._id, tutorId: tA._id, dayOfWeek: 1, startTime: '20:00', endTime: '20:30', active: true })
  await ClassSlot.create({ studentId: s2._id, tutorId: tB._id, dayOfWeek: 2, startTime: '21:00', endTime: '21:30', active: true })
  await ClassSlot.create({ studentId: s3._id, tutorId: tB._id, dayOfWeek: 3, startTime: '21:00', endTime: '21:30', active: true })

  const quran = (surah, from, to, words, extra = {}) => ({ ref: { kind: 'quran', surah, ayahFrom: from, ayahTo: to }, words, ayah: `${surah}:${from}-${to}`, ...extra })
  const lesson = (studentId, tutorId, d, items, extra = {}) => LessonEntry.create({
    studentId, tutorId, date: daysAgo(d), schemaVersion: 2, items,
    wordsRead: items.reduce((n, i) => n + (i.words || 0), 0), ...extra,
  })
  const session = (studentId, tutorId, d, extra = {}) => ClassSession.create({
    studentId, tutorId, date: daysAgo(d), scheduledStart: '20:00', scheduledEnd: '20:30', status: 'completed', attendance: 'on_time', ...extra,
  })

  // s1: five weeks of Quran (A then B), one repeat, a legacy row, a Hifz sabqi portion.
  for (let i = 0; i < 10; i++) {
    const d = 35 - i * 3 // 35, 32, … 8
    await lesson(s1._id, i < 7 ? tA._id : tB._id, d, [quran(2, 1 + i * 5, 5 + i * 5, 50)], { quality: i === 2 ? 'not_good' : 'good' })
    await session(s1._id, i < 7 ? tA._id : tB._id, d)
  }
  await lesson(s1._id, tA._id, 5, [quran(2, 1, 5, 50, { repeat: true })], { quality: 'normal' })
  await lesson(s1._id, tA._id, 4, [{ ...quran(2, 51, 55, 40), portion: 'sabqi', ref: { kind: 'quran', surah: 2, ayahFrom: 51, ayahTo: 55, pageFrom: 3, pageTo: 4 } }], { quality: 'excellent' })
  await LessonEntry.create({ studentId: s1._id, tutorId: tA._id, date: daysAgo(3), customText: 'Old style lesson', items: [] })
  await session(s1._id, tA._id, 6, { status: 'missed', attendance: 'no_show', missedReason: 'student_absent' })
  await session(s1._id, tA._id, 2, { status: 'missed', attendance: '', missedReason: 'not_started', missedBy: 'job' })
  await session(s1._id, tA._id, -1, { status: 'scheduled', attendance: '' })
  await StudentLessonState.create({ studentId: s1._id, quran: { surah: 2, ayah: 50 }, targetKhatmDate: new Date(today.getTime() + 365 * DAY) })

  console.log('\nA5 Summary for any range')
  let r = await call(admin, 'GET', `/student-progress/${s1._id}/summary`)
  ok(r.status === 200, 'staff read the all-time summary', String(r.status))
  let sm = r.data
  ok(sm.words.total === 590 && sm.words.new === 500 && sm.words.revision === 90, 'words: 590 = 500 new + 90 revision (repeat + sabqi)', JSON.stringify(sm.words))
  ok(sm.pages.revision === 2, 'typed pages count (2 revision pages)', JSON.stringify(sm.pages))
  ok(sm.repeats === 1, 'one repeat', String(sm.repeats))
  ok(sm.classes.held === 10 && sm.classes.missed === 1 && sm.classes.excused === 1 && sm.classes.upcoming === 1, 'classes: 10 held, 1 missed, 1 excused, 1 upcoming', JSON.stringify(sm.classes))
  ok(sm.classes.byReason.not_started === 1 && sm.classes.byReason.student_absent === 1, 'missed by reason')
  ok(sm.attendanceRate === 91, 'attendance rate leaves the excused class out', String(sm.attendanceRate))
  ok(sm.quality.not_good === 1 && sm.quality.good === 9 && sm.quality.excellent === 1 && sm.quality.normal === 1, 'quality distribution', JSON.stringify(sm.quality))
  ok(sm.lessons.total === 13 && sm.lessons.structured === 12, '13 lessons, 12 structured (the legacy row still counts as a lesson)', JSON.stringify({ t: sm.lessons.total, s: sm.lessons.structured }))
  ok(sm.lessons.list.some(l => l.taught === 'Old style lesson'), 'the legacy lesson shows its text')
  const pA = sm.perTeacher.find(t => t.name === 'Tutor A'), pB = sm.perTeacher.find(t => t.name === 'Tutor B')
  ok(pA && pB && pB.lessons === 3 && pB.words === 150 && pB.held === 3, 'per teacher: Tutor B 3 lessons, 150 words, 3 held', JSON.stringify(pB))
  ok(sm.perDay.length >= 10 && sm.perDay[0].day < sm.perDay[sm.perDay.length - 1].day, 'per day, oldest first')
  ok(sm.pace.wordsPerClass === 49 && sm.pace.newWordsPerWeek > 0, 'pace per class and per week', JSON.stringify(sm.pace))

  r = await call(admin, 'GET', `/student-progress/${s1._id}/summary?from=${iso(daysAgo(9))}&to=${iso(daysAgo(1))}`)
  sm = r.data
  ok(r.status === 200 && sm.range.from === iso(daysAgo(9)) && sm.lessons.total === 4, 'a narrower range: 4 lessons in the last 9 days', JSON.stringify(sm?.lessons?.total))
  ok(sm.words.total === 140 && sm.classes.held === 1 && sm.classes.missed === 1 && sm.classes.excused === 1, 'range totals', JSON.stringify({ w: sm.words, c: sm.classes }))

  r = await call(stUser, 'GET', `/lessons/summary/${s1._id}`)
  ok(r.status === 200 && r.data.words.total === 590, 'the student reads their own summary')
  r = await call(stUser, 'GET', `/lessons/summary/${s2._id}`)
  ok(r.status === 403 || r.status === 404, "a student can't read another student's summary", String(r.status))
  r = await call(stUser, 'GET', `/student-progress/${s1._id}/summary`)
  ok(r.status === 403, 'students have no staff progress view', String(r.status))

  r = await call(admin, 'GET', `/student-progress/${s1._id}/classes?from=${iso(daysAgo(9))}&to=${iso(daysAgo(1))}`)
  ok(r.status === 200 && r.data.total === 3 && r.data.records.some(c => c.missedReason === 'not_started'), 'classes take from/to (3) and carry the reason', JSON.stringify(r.data?.total))
  r = await call(admin, 'GET', `/student-progress/${s1._id}/lessons?from=${iso(daysAgo(9))}&to=${iso(daysAgo(1))}`)
  ok(r.status === 200 && r.data.total === 4 && r.data.records.some(l => l.quality === 'excellent'), 'lessons take from/to (4) and carry the quality', JSON.stringify(r.data?.total))

  console.log('\nA6 Needs attention — the rules')
  let risk = computeRisk({ lessons: [], classes: [], openRevise: 0 })
  ok(risk.tag === 'New' && risk.score < ATTENTION_THRESHOLD, 'a new student is "No lessons yet", not flagged')
  risk = computeRisk({ lessons: Array.from({ length: 6 }, () => ({ mistakes: 0, quality: 'good' })), classes: [] })
  ok(risk.tag === 'Clean' && risk.score < ATTENTION_THRESHOLD, 'six clean lessons read as Clean')
  risk = computeRisk({ lessons: [0, 0, 1, 4, 5, 6].map(m => ({ mistakes: m, quality: 'normal' })) })
  ok(/Mistakes per lesson up/.test(risk.reason) && risk.score >= ATTENTION_THRESHOLD, 'rising mistakes flag', `${risk.score} ${risk.reason}`)
  risk = computeRisk({ classes: [{ missed: false }, { missed: true }, { missed: false }, { missed: true }, { missed: true }], lessons: [{ mistakes: 0 }] })
  ok(/Missed 3 of the last 5 classes/.test(risk.reason) && risk.score >= ATTENTION_THRESHOLD, 'absences flag', `${risk.score} ${risk.reason}`)
  risk = computeRisk({ lessons: ['not_good', 'good', 'not_good', 'normal', 'not_good'].map(q => ({ mistakes: 0, quality: q })) })
  ok(/Not good in 3 of the last 5/.test(risk.reason), 'Not good flag', risk.reason)
  risk = computeRisk({ lessons: [1, 1, 1, 1].map(() => ({ mistakes: 0, repeat: true })) })
  ok(/Same portion read again in 4/.test(risk.reason), 'repeats flag', risk.reason)
  risk = computeRisk({ lessons: [{ mistakes: 0 }], openRevise: 4 })
  ok(/4 words or portions still to practise/.test(risk.reason) && risk.score < ATTENTION_THRESHOLD, 'a few words to practise is noted but not flagged on its own', `${risk.score}`)
  risk = computeRisk({ lessons: ['not_good', 'not_good', 'not_good'].map(q => ({ mistakes: 0, quality: q })), classes: [{ missed: true }, { missed: true }] })
  ok(risk.signals.length === 2 && risk.score > 30 + 3 * 14, 'two signals: the strongest in full plus a quarter of the next', `${risk.score} ${JSON.stringify(risk.signals)}`)

  console.log('\nA6 Needs attention — stored and shared')
  for (let i = 0; i < 5; i++) {
    await lesson(s2._id, tB._id, 10 - i, [quran(1, 1, 7, 29, { mistakes: [{ verseKey: '1:2', position: 1, kind: 'letter' }] })], { quality: i % 2 ? 'normal' : 'not_good' })
    await session(s2._id, tB._id, 10 - i, i < 3 ? { status: 'missed', attendance: 'no_show', missedReason: 'student_absent' } : {})
  }
  await ReviseItem.create([1, 2, 3].map(() => ({ studentId: s2._id, source: 'mistake', ref: { kind: 'quran', surah: 1, ayahFrom: 1, ayahTo: 7 }, status: 'open' })))
  risk = await refreshRisk(s2._id)
  ok(risk.score >= ATTENTION_THRESHOLD, 'the struggling student is over the line', `${risk.score} ${risk.reason}`)
  const st2 = await StudentLessonState.findOne({ studentId: s2._id }).lean()
  ok(st2.risk.score === risk.score && st2.risk.signals.length >= 2 && st2.risk.alertedAt, 'score, reasons and alert time are stored')
  ok(await Notification.countDocuments({ userId: uB._id, type: 'needs_attention' }) === 1, 'their tutor is told')
  ok(await Notification.countDocuments({ userId: uA._id, type: 'needs_attention' }) === 0, 'another tutor is not')
  await refreshRisk(s2._id)
  ok(await Notification.countDocuments({ userId: uB._id, type: 'needs_attention' }) === 1, 'refreshing again tells nobody twice')

  // s3: at risk, never scored → the sweep scores it silently.
  for (let i = 0; i < 3; i++) await session(s3._id, tB._id, 5 - i, { status: 'missed', attendance: 'no_show', missedReason: 'student_absent' })
  const swept = await runRiskSweep()
  ok(swept >= 1, 'the sweep scores students it has not seen', String(swept))
  const st3 = await StudentLessonState.findOne({ studentId: s3._id }).lean()
  ok(st3?.risk?.score >= ATTENTION_THRESHOLD, 'the absent student is over the line', JSON.stringify(st3?.risk))
  ok(await Notification.countDocuments({ type: 'needs_attention', 'payload.studentId': String(s3._id) }) === 0, 'the first score is silent')
  ok(await runRiskSweep() === 0, 'a second sweep has nothing stale')

  r = await call(admin, 'GET', '/student-progress/attention')
  const names = (r.data?.records || []).map(x => x.student.name)
  ok(r.status === 200 && names.includes('Struggling Two') && names.includes('Silent Three') && !names.includes('Student One'), 'staff see everyone over the line', JSON.stringify(names))
  ok(r.data.records[0].reason && r.data.records[0].score >= r.data.records[r.data.records.length - 1].score, 'highest first, each with a reason')
  r = await call(uA, 'GET', '/student-progress/attention')
  ok(r.status === 200 && r.data.records.length === 0, "tutor A sees none — they aren't theirs", JSON.stringify(r.data))
  r = await call(uB, 'GET', '/student-progress/attention')
  ok(r.status === 200 && r.data.records.length === 2, 'tutor B sees their two', String(r.data?.records?.length))
  r = await call(admin, 'GET', '/student-progress/attention?mine=1')
  ok(r.status === 200 && r.data.records.length === 0, '?mine=1 limits staff to their own students (none)')
  r = await call(stUser, 'GET', '/student-progress/attention')
  ok(r.status === 403, 'students are refused', String(r.status))

  console.log('\nA6 Notify tutor — the office asks the tutor to look')
  r = await call(admin, 'GET', '/student-progress/attention')
  const two = r.data.records.find(x => x.student.name === 'Struggling Two')
  ok(two?.tutors?.length === 1 && two.tutors[0].name === 'Tutor B' && two.tutors[0].hasLogin === true && two.lastNudge === null,
    "the office's list names the tutor and has no nudge yet", JSON.stringify(two?.tutors))
  r = await call(uB, 'GET', '/student-progress/attention')
  ok(r.data.records.every(x => !('tutors' in x)), "a tutor's own list carries no tutor names")
  r = await call(admin, 'POST', `/student-progress/${s2._id}/notify-tutor`, { note: 'Go slower this week' })
  ok(r.status === 200 && r.data.sent === 1 && r.data.tutors[0] === 'Tutor B', 'Notify tutor tells Tutor B', JSON.stringify(r.data))
  const nudge = await Notification.findOne({ userId: uB._id, type: 'attention_nudge' }).lean()
  ok(nudge?.payload?.studentId === String(s2._id) && nudge.payload.note === 'Go slower this week' && nudge.payload.signals.length > 0 && nudge.payload.byName === 'admin',
    'the notification carries the student, the reasons, the note and who sent it', JSON.stringify(nudge?.payload))
  ok(await Notification.countDocuments({ userId: uA._id, type: 'attention_nudge' }) === 0, 'another tutor is not told')
  r = await call(admin, 'GET', '/student-progress/attention')
  ok(r.data.records.find(x => x.student.name === 'Struggling Two')?.lastNudge?.byName === 'admin', 'the list shows it was sent, and by whom')
  r = await call(uB, 'POST', `/student-progress/${s2._id}/notify-tutor`, {})
  ok(r.status === 403, "tutors can't send it", String(r.status))
  r = await call(stUser, 'POST', `/student-progress/${s2._id}/notify-tutor`, {})
  ok(r.status === 403, "students can't either", String(r.status))
  const lone = await Student.create({ name: 'No Tutor', rollNo: 'HID-9', status: 'active' })
  r = await call(admin, 'POST', `/student-progress/${lone._id}/notify-tutor`, {})
  ok(r.status === 409 && r.data.code === 'no_tutor', 'a student with no tutor: says so', JSON.stringify(r.data))
  r = await call(admin, 'POST', `/student-progress/${new mongoose.Types.ObjectId()}/notify-tutor`, {})
  ok(r.status === 404, 'an unknown student is 404', String(r.status))

  console.log('\nA6 Reports')
  r = await call(admin, 'GET', '/reports/weak-students')
  const weak = r.data?.records || []
  const w2 = weak.find(x => x.student.name === 'Struggling Two')
  ok(r.status === 200 && w2 && w2.notGood === 3 && w2.mistakes === 5 && w2.openRevise === 3 && w2.risk?.score >= ATTENTION_THRESHOLD, 'weak students: Not good, marks, words to practise, score', JSON.stringify(w2))
  ok(weak[0].student.name === 'Struggling Two' || weak[0].student.name === 'Silent Three', 'worst first')
  r = await call(admin, 'GET', `/reports/weak-students?from=${iso(daysAgo(40))}&to=${iso(daysAgo(20))}`)
  ok(r.status === 200 && !(r.data.records || []).some(x => x.student.name === 'Struggling Two' && x.lessons > 0), "a range before s2's lessons has none of their lessons")
  r = await call(uA, 'GET', '/reports/weak-students')
  ok(r.status === 200 && (r.data.records || []).every(x => x.student.name === 'Student One'), 'a tutor sees only their own students', JSON.stringify((r.data.records || []).map(x => x.student.name)))

  r = await call(admin, 'GET', '/reports/absences')
  const abs = r.data?.records || []
  const a1 = abs.find(x => x.student.name === 'Student One'), a2 = abs.find(x => x.student.name === 'Struggling Two')
  ok(r.status === 200 && a1?.missed === 1 && a1?.excused === 1 && a1?.held === 10, 'absences: Student One 1 missed, 1 excused, 10 held', JSON.stringify(a1))
  ok(a2?.missed === 3 && abs.indexOf(a2) < abs.indexOf(a1), 'most absences first', JSON.stringify(abs.map(x => [x.student.name, x.missed])))
  r = await call(admin, 'GET', `/reports/absences?from=${iso(daysAgo(7))}&to=${iso(daysAgo(1))}`)
  ok(r.status === 200 && !(r.data.records || []).some(x => x.student.name === 'Struggling Two'), "s2's absences (8–10 days ago) are outside the last week")
  r = await call(uB, 'GET', '/reports/absences')
  ok(r.status === 200 && !(r.data.records || []).some(x => x.student.name === 'Student One'), 'tutor B sees only their students')
  r = await call(stUser, 'GET', '/reports/absences')
  ok(r.status === 403, 'students are refused', String(r.status))

  console.log('\nA7 Forecast')
  ok(remainingWords(114, 6) === 0, 'nothing left after the last ayah')
  ok(remainingWords(2, 286) === wordsInRange(3, 1, 114, 6), 'the rest of the Quran after Al-Baqarah')
  const juz29 = wordsInRange(1, 1, 77, 50)
  ok(remainingWords(78, 1, { ammaFirst: true }) === wordsInRange(78, 2, 114, 6) + juz29, 'a Juz Amma-first reader still has paras 1–29 to go')
  ok(remainingWords(78, 1) === wordsInRange(78, 2, 114, 6), 'a reader who came through paras 1–29 has only the rest of para 30')
  ok(remainingWords(null, null) === TOTAL_WORDS, 'no position = the whole Quran')
  let f = forecastKhatm({ position: { surah: 2, ayah: 50 }, lessons: [{ date: daysAgo(10), words: 50 }, { date: daysAgo(5), words: 50 }] })
  ok(f.enough === false && /3 weeks/.test(f.reason) && f.readyAfter, 'two weeks of lessons is not enough yet', JSON.stringify(f))
  f = forecastKhatm({ position: { surah: 2, ayah: 50 }, lessons: [] })
  ok(f.enough === false && /No Quran lessons/.test(f.reason), 'no structured Quran lessons yet')
  f = forecastKhatm({ position: { surah: 2, ayah: 50 }, lessons: Array.from({ length: 12 }, (_, i) => ({ date: daysAgo(40 - i * 3), words: 70 })), classDates: Array.from({ length: 12 }, (_, i) => daysAgo(40 - i * 3)) })
  ok(f.enough && f.forecast?.date > today && /\d{4}/.test(f.forecast.month) && f.pace.wordsPerWeek > 0 && f.pace.classesPerWeek > 0, 'a forecast month at a steady pace', JSON.stringify({ pace: f.pace, fc: f.forecast }))

  r = await call(admin, 'GET', `/student-progress/${s1._id}/forecast`)
  ok(r.status === 200 && r.data.enough === true && r.data.position.label === 'Al-Baqarah 50', 'staff forecast for Student One', JSON.stringify(r.data).slice(0, 220))
  ok(r.data.pace.wordsPerWeek > 0 && r.data.forecast?.month && r.data.percentDone >= 0, 'with pace, month and percent done')
  ok(r.data.target?.wordsPerWeekNeeded > r.data.pace.wordsPerWeek && r.data.target.onTrack === false, 'a one-year target needs a faster pace — not on track', JSON.stringify(r.data.target))
  r = await call(stUser, 'GET', `/lessons/forecast/${s1._id}`)
  ok(r.status === 200 && r.data.forecast?.month, 'the student reads their own forecast')
  r = await call(stUser, 'GET', `/lessons/forecast/${s2._id}`)
  ok(r.status === 403 || r.status === 404, "but not another student's", String(r.status))
  r = await call(admin, 'GET', `/student-progress/${s3._id}/forecast`)
  ok(r.status === 200 && r.data.enough === false, 'a student with no Quran lessons gets "not enough data"')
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
