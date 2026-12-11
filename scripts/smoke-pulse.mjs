// Smoke test for Academy Pulse (/api/portal/pulse, pulse.view).
//
// Covers:
//   • the shift in progress: done / live / late / missed / not logged / upcoming,
//     counted by start time and listed with names; an after-midnight class
//     belongs to the evening's shift; a class from the previous shift is left out
//   • the last two weeks: per shift-day held / missed / not logged, this week vs last
//   • what is waiting: open + urgent complaints, tutor-change requests, admissions
//   • students who need attention count active students only
//   • the feed (complaint, fee receipt, a student who left), the pulse score's range
//   • the briefing: rules when no AI is set up; checkBrief refuses invented numbers
//   • access: super_admin only by default — admin, tutor and student accounts 403
//
// Runs against a THROWAWAY database (dbName hidaya_pulse_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-pulse.mjs
import 'dotenv/config'
// No AI in the smoke: the briefing must fall back to the rules version.
for (const k of ['GROQ_API_KEY', 'GROQ_API_KEYS', 'GEMINI_API_KEY', 'GEMINI_API_KEYS', 'OPENAI_API_KEY', 'OPENAI_API_KEYS']) delete process.env[k]
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import ClassSession from '../models/ClassSession.js'
import Complaint from '../models/Complaint.js'
import TutorChangeRequest from '../models/TutorChangeRequest.js'
import AdmissionApplication from '../models/AdmissionApplication.js'
import StudentLessonState from '../models/StudentLessonState.js'
import StudentStatusHistory from '../models/StudentStatusHistory.js'
import FeeTrackerReceipt from '../models/FeeTrackerReceipt.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { buildPulse, classState, checkBrief, briefFacts, rulesBrief, resetPulseCache } from '../services/academyPulse.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'
import portalPulseRoutes from '../routes/portalPulseRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_pulse_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

const app = express()
app.use(express.json())
app.use('/api/portal/pulse', portalPulseRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api/portal/pulse`
const tokenFor = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function call(user, path = '') {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${tokenFor(user)}` } })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}

// A class at a Pakistan wall-clock instant: stored on its PKT calendar day.
const PK = 5 * 3600_000
const MIN = 60_000
const hhmm = (ms) => new Date(ms + PK).toISOString().slice(11, 16)
const pkDay = (ms) => new Date(new Date(ms + PK).toISOString().slice(0, 10) + 'T00:00:00Z')
const cls = (tutor, student, startMs, minutes, extra = {}) => ClassSession.create({
  tutorId: tutor._id, studentId: student._id, date: pkDay(startMs), scheduledStart: hhmm(startMs), scheduledEnd: hhmm(startMs + minutes * MIN), ...extra,
})

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
  const owner = await mkUser('owner', 'super_admin')
  const admin = await mkUser('admin', 'admin')
  const tutorUser = await mkUser('tutor', 'tutor')

  const t1 = await TutorProfile.create({ userId: tutorUser._id, tutorId: 'T01', name: 'Tutor One', status: 'active' })
  const t2u = await mkUser('tutor2', 'tutor')
  const t2 = await TutorProfile.create({ userId: t2u._id, tutorId: 'T02', name: 'Tutor Two', status: 'active' })
  const s = []
  for (let i = 1; i <= 8; i++) s.push(await Student.create({ name: `Student ${i}`, rollNo: `HID${i}`, status: 'active' }))
  const leaver = await Student.create({ name: 'Gone Student', rollNo: 'HID99', status: 'left' })
  const studentUser = await mkUser('studentacct', 'student', { linkedStudentId: s[0]._id })

  // "Now" = 23:30 PKT on a fixed evening; its shift began 07:00 that morning.
  const now = Date.parse('2026-12-10T23:30:00+05:00')
  const shift = currentShiftDate(new Date(now))
  ok(shift === '2026-12-10', 'the shift in progress at 23:30 PKT is that day', shift)

  console.log('\nThe shift in progress')
  await cls(t1, s[0], now - 90 * MIN, 30, { status: 'completed', attendance: 'late' })
  await cls(t1, s[1], now - 10 * MIN, 30, { status: 'started', tutorStartedAt: new Date(now - 8 * MIN) })
  await cls(t2, s[2], now - 15 * MIN, 30)                                       // should have started
  await cls(t2, s[3], now - 120 * MIN, 30)                                      // ended, never updated
  await cls(t2, s[4], now - 60 * MIN, 30, { status: 'missed', attendance: 'no_show' })
  await cls(t1, s[5], now + 60 * MIN, 30)                                       // later tonight
  await cls(t1, s[6], Date.parse('2026-12-11T03:00:00+05:00'), 30)              // after midnight → same shift
  await cls(t1, s[7], Date.parse('2026-12-10T05:00:00+05:00'), 30, { status: 'completed' }) // the PREVIOUS shift's tail

  const p = await buildPulse(now)
  const c = p.shift.counts
  ok(c.total === 7, 'seven classes belong to this shift (the 05:00 one is the previous shift)', JSON.stringify(c))
  ok(c.done === 1 && c.live === 1 && c.late === 1 && c.unlogged === 1 && c.missed === 1 && c.upcoming === 2, 'each class has the right state', JSON.stringify(c))
  ok(p.shift.live[0]?.student === 'Student 2' && p.shift.live[0].minutesIn === 8, 'a running class is listed with its minutes in', JSON.stringify(p.shift.live))
  ok(p.shift.late[0]?.student === 'Student 3' && p.shift.late[0].minutesLate === 15 && p.shift.late[0].tutor === 'Tutor Two', 'a late class is listed with its tutor and minutes late', JSON.stringify(p.shift.late))
  ok(p.shift.unlogged[0]?.student === 'Student 4', 'a class that ended without an update is listed')
  ok(p.shift.missed[0]?.reason === 'student_absent' && p.shift.missedBy.student_absent === 1, 'a no-show counts as the student not coming')
  ok(p.shift.lateArrivals === 1, 'a late arrival is counted')
  ok(p.shift.hours.reduce((a, h) => a + h.total, 0) === 7 && p.shift.hours[3].total === 1, 'classes are spread over the clock by start hour, 03:00 included')
  ok(p.shift.tutors.teaching === 2 && p.shift.tutors.liveNow === 1, 'tutors teaching and teaching now', JSON.stringify(p.shift.tutors))
  ok(p.shift.progress > 0.6 && p.shift.progress < 0.7, 'the shift progress is about two thirds at 23:30', String(p.shift.progress))
  ok(classState({ status: 'scheduled', date: pkDay(now + 5 * MIN), scheduledStart: hhmm(now + 5 * MIN), scheduledEnd: hhmm(now + 35 * MIN) }, now) === 'upcoming', 'classState: not yet started is upcoming')

  console.log('\nThe last two weeks')
  const y = Date.parse('2026-12-09T22:00:00+05:00')
  await cls(t1, s[0], y, 30, { status: 'completed' })
  await cls(t1, s[1], y + 30 * MIN, 30, { status: 'completed' })
  await cls(t2, s[2], y + 60 * MIN, 30, { status: 'missed' })
  await cls(t2, s[3], Date.parse('2026-12-10T02:00:00+05:00'), 30)            // 02:00 → the 9th's shift, never updated
  resetPulseCache()
  const p2 = await buildPulse(now)
  const yd = p2.week.series.find(d => d.date === '2026-12-09')
  // The 9th's shift: 22:00 + 22:30 held, 23:00 missed, 02:00 never updated, and
  // the 05:00 class dated the 10th (completed) — 3 held, 1 missed, 1 not logged.
  ok(yd && yd.held === 3 && yd.missed === 1 && yd.unlogged === 1 && yd.scheduled === 5, "yesterday's shift includes its after-midnight classes (02:00 and 05:00)", JSON.stringify(yd))
  ok(!p2.week.series.some(d => d.date === '2026-12-10'), "today's shift is not in the two-week series")
  ok(p2.week.series.length === 14, 'fourteen days in the series')
  ok(p2.week.thisWeek.held === 3 && p2.week.thisWeek.attendance === 75, 'this week: held and attendance %', JSON.stringify(p2.week.thisWeek))

  console.log('\nWaiting on someone, students, feed')
  await Complaint.create({ representative: 'admin', studentId: s[0]._id, complainant: 'mother', text: 'The class started late twice this week and the tutor did not explain', priority: 'urgent', status: 'open' })
  await Complaint.create({ representative: 'admin', studentId: s[1]._id, complainant: 'father', text: 'Fine now', status: 'resolved', againstTutorId: t2._id })
  await TutorChangeRequest.create({ studentId: s[2]._id, track: 'nazra', status: 'pending' })
  await AdmissionApplication.collection.insertOne({ status: 'pending', createdAt: new Date() })
  await StudentLessonState.create({ studentId: s[3]._id, risk: { score: 80, signals: ['Missed 4 of the last 5 classes'] } })
  await StudentLessonState.create({ studentId: leaver._id, risk: { score: 95, signals: ['Missed 5 of the last 5 classes'] } })
  await StudentStatusHistory.create({ studentId: leaver._id, status: 'left', reasonCode: 'fees', effectiveDate: new Date(now - 3600_000) })
  await FeeTrackerReceipt.create({ receiptNo: 'FT-2026-0001', year: 2026, month: 12, groupKey: 's:x', amount: 12000, currency: 'PKR', payerName: 'Mr Khan', lines: [] })
  resetPulseCache()
  const p3 = await buildPulse(now)
  const item = (k) => p3.waiting.items.find(i => i.key === k)
  ok(item('complaints').count === 1 && item('complaints').hot === 1, 'one open complaint, marked urgent', JSON.stringify(item('complaints')))
  ok(p3.waiting.complaints.latest[0]?.student === 'Student 1', 'the open complaint names the student')
  ok(item('tutorChanges').count === 1 && item('admissions').count === 1, 'a pending tutor change and an admission form')
  ok(p3.people.attention.count === 1 && p3.people.attention.top[0]?.name === 'Student 4', 'needs attention counts active students only (the leaver is not)', JSON.stringify(p3.people.attention))
  ok(p3.people.active === 8, 'eight active students')
  ok(p3.feed.some(e => e.kind === 'complaint') && p3.feed.some(e => e.kind === 'left' && /Gone Student/.test(e.title)) && p3.feed.some(e => /Fee receipt · PKR 12,000/.test(e.title)), 'the feed has the complaint, the leaver and the fee receipt', JSON.stringify(p3.feed.map(e => e.title)))
  ok(p3.money.tracker[0]?.receipts === 1 && p3.money.tracker[0].total === 12000, 'Fee Tracker receipts are shown on their own')
  ok(p3.pulse.score >= 0 && p3.pulse.score <= 100 && p3.pulse.parts.length === 5, 'the pulse score is 0–100 with five parts', JSON.stringify(p3.pulse))
  const bt = p3.waiting.complaints.byTutor
  ok(bt.length === 1 && bt[0].name === 'Tutor Two' && bt[0].count === 1 && bt[0].open === 0, 'complaints against a tutor in the last 30 days are grouped by tutor (resolved ones count too)', JSON.stringify(bt))
  ok(p3.fees && typeof p3.fees.owedPkr === 'number' && p3.fees.families && Array.isArray(p3.fees.top) && p3.fees.links.count === 0, 'fees due come from the Fee Tracker board', JSON.stringify(p3.fees)?.slice(0, 200))

  console.log('\nThe briefing')
  const facts = briefFacts(p3)
  const rules = rulesBrief(p3)
  ok(rules.headline.includes(`${p3.pulse.score}/100`) && rules.points.length >= 3, 'the rules briefing has a headline and points', JSON.stringify(rules))
  ok(checkBrief(rules, facts) !== null, "the rules briefing passes the number check (it uses only the snapshot's numbers)")
  ok(checkBrief({ headline: 'All good', points: ['812 classes held', 'Fine'], actions: [] }, facts) === null, 'an AI answer with an invented number is refused')
  ok(checkBrief({ headline: 'Steady', points: [`${facts.this_week.held} classes held this week`, 'Two complaints'], actions: ['Call the tutors'] }, facts) !== null, 'an AI answer using the given numbers is kept')
  ok(checkBrief({ headline: '', points: ['a', 'b'] }, facts) === null, 'an AI answer with no headline is refused')

  console.log('\nAccess')
  resetPulseCache()
  let r = await call(owner)
  ok(r.status === 200 && r.data?.shift && r.data?.pulse, 'the owner (super_admin) gets the snapshot', JSON.stringify(r.data)?.slice(0, 200))
  r = await call(owner, '/brief')
  ok(r.status === 200 && r.data?.source === 'rules' && r.data.headline, 'with no AI set up the briefing is written from the numbers', JSON.stringify(r.data))
  ok((await call(admin)).status === 403, 'admin does not have it by default')
  ok((await call(tutorUser)).status === 403, 'tutors are refused')
  ok((await call(studentUser)).status === 403, 'student accounts are refused')
} catch (err) {
  fail++
  console.error('  ✗ crashed:', err)
} finally {
  server.close()
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
