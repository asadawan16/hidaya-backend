// Smoke test for Phase 2 D4 — leaving reasons and the retention report.
//
// Covers:
//   • setting a student to "left" needs a reason, in both the status change and
//     the edit form; the reason and note are kept on the history row
//   • other status changes need no reason
//   • the retention report: studying at month start, joins, left by reason,
//     retention %, someone who left and came back, sources of joins, totals,
//     the month range, permissions
//   • fixes (Dec 2026): a student ADDED as left needs a reason too; an unknown
//     status is 400 (was 500); imported leavers (a "left" row dated on the
//     joining day) are "left, date not known" — not counted as leaving in their
//     join month, totalled in leftDateUnknown instead
//
// Runs against a THROWAWAY database (dbName hidaya_retention_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-retention.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import StudentStatusHistory from '../models/StudentStatusHistory.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { monthRange } from '../services/retentionReport.js'
import portalStudentRoutes from '../routes/portalStudentRoutes.js'
import portalReportRoutes from '../routes/portalReportRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_retention_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

const app = express()
app.use(express.json())
app.use('/api/portal/students', portalStudentRoutes)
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
// Noon PKT on a day, so month boundaries are never in doubt.
const day = (s) => new Date(`${s}T12:00:00+05:00`)

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id] })
  const admin = await mkUser('admin', 'admin')
  const tutor = await mkUser('tutor', 'tutor')

  console.log('\nA reason is needed to leave')
  const s1 = await Student.create({ name: 'Leaver One', rollNo: 'R-1', status: 'active', joiningDate: day('2026-08-03') })
  let r = await call(admin, 'PATCH', `/students/${s1._id}/status`, { status: 'left', reasonCode: '' })
  ok(r.status === 400 && r.data.code === 'reason_required', 'status change to left without a reason is refused', JSON.stringify(r.data))
  ok((await Student.findById(s1._id).lean()).status === 'active', 'and nothing changed')
  r = await call(admin, 'PATCH', `/students/${s1._id}/status`, { status: 'left', reasonCode: 'nonsense' })
  ok(r.status === 400, 'an unknown reason is refused')
  r = await call(admin, 'PATCH', `/students/${s1._id}/status`, { status: 'left', reasonCode: 'fees', reasonNote: 'Could not afford after Ramadan', comment: 'Called the mother' })
  ok(r.status === 200 && r.data.student.status === 'left', 'with a reason it goes through')
  const h1 = await StudentStatusHistory.findOne({ studentId: s1._id, status: 'left' }).lean()
  ok(h1.reasonCode === 'fees' && h1.reasonNote === 'Could not afford after Ramadan' && h1.comment === 'Called the mother', 'reason, note and comment are on the history row')
  r = await call(admin, 'PATCH', `/students/${s1._id}/status`, { status: 'left' })
  ok(r.status === 200, 'already left: no reason asked again')

  const s2 = await Student.create({ name: 'Form Leaver', rollNo: 'R-2', status: 'active', joiningDate: day('2026-08-10') })
  r = await call(admin, 'PATCH', `/students/${s2._id}`, { status: 'left', name: 'Form Leaver', leftReason: '' })
  ok(r.status === 400 && r.data.code === 'reason_required', 'the edit form needs a reason too')
  ok((await Student.findById(s2._id).lean()).status === 'active', 'and saves nothing without it')
  r = await call(admin, 'PATCH', `/students/${s2._id}`, { status: 'left', leftReason: 'timing', leftNote: 'School hours changed' })
  const h2 = await StudentStatusHistory.findOne({ studentId: s2._id, status: 'left' }).lean()
  ok(r.status === 200 && h2?.reasonCode === 'timing' && h2.reasonNote === 'School hours changed', 'the edit form records the reason')
  r = await call(admin, 'PATCH', `/students/${s2._id}/status`, { status: 'active' })
  ok(r.status === 200, 'coming back needs no reason')
  r = await call(admin, 'PATCH', `/students/${s2._id}/status`, { status: 'leave' })
  ok(r.status === 200, 'going on leave needs no reason')
  r = await call(admin, 'PATCH', `/students/${s2._id}/status`, { status: 'gone' })
  ok(r.status === 400 && r.data.code === 'bad_status', 'an unknown status is 400, not a server error', JSON.stringify(r))
  r = await call(admin, 'PATCH', `/students/${s2._id}`, { status: 'gone' })
  ok(r.status === 400, 'the edit form too')

  console.log('\nForms from before D4 (no reason field at all) record "unknown"')
  const s3 = await Student.create({ name: 'Old Form One', rollNo: 'R-3', status: 'active', joiningDate: day('2026-08-12') })
  r = await call(admin, 'PATCH', `/students/${s3._id}/status`, { status: 'left', comment: 'old modal' })
  const h4 = await StudentStatusHistory.findOne({ studentId: s3._id, status: 'left' }).lean()
  ok(r.status === 200 && h4?.reasonCode === 'unknown', 'status modal without the field: left, reason unknown', JSON.stringify(r.data))
  const s4 = await Student.create({ name: 'Old Form Two', rollNo: 'R-4', status: 'active', joiningDate: day('2026-08-12') })
  r = await call(admin, 'PATCH', `/students/${s4._id}`, { status: 'left', name: 'Old Form Two' })
  const h5 = await StudentStatusHistory.findOne({ studentId: s4._id, status: 'left' }).lean()
  ok(r.status === 200 && h5?.reasonCode === 'unknown', 'edit form without the field: left, reason unknown', JSON.stringify(r.data))
  r = await call(admin, 'POST', '/students', { name: 'Old Form Three', status: 'left' })
  const h6 = r.data?._id && await StudentStatusHistory.findOne({ studentId: r.data._id, status: 'left' }).lean()
  ok(r.status === 201 && h6?.reasonCode === 'unknown', 'added as left without the field: reason unknown', JSON.stringify(r.data))

  console.log('\nAdded as left')
  r = await call(admin, 'POST', '/students', { name: 'Old Leaver', status: 'left', leftReason: '' })
  ok(r.status === 400 && r.data.code === 'reason_required' && !(await Student.exists({ name: 'Old Leaver' })), 'adding a student as left without a reason is refused, nothing saved', JSON.stringify(r.data))
  r = await call(admin, 'POST', '/students', { name: 'Old Leaver', status: 'left', leftReason: 'moved', leftNote: 'Moved abroad' })
  const h3 = r.data?._id && await StudentStatusHistory.findOne({ studentId: r.data._id, status: 'left' }).lean()
  ok(r.status === 201 && h3?.reasonCode === 'moved' && h3.reasonNote === 'Moved abroad', 'with a reason it is added, the reason on its history row', JSON.stringify(h3))
  r = await call(admin, 'POST', '/students', { name: 'New Active' })
  ok(r.status === 201, 'an ordinary new student needs no reason')

  console.log('\nThe retention report')
  await Student.deleteMany({}); await StudentStatusHistory.deleteMany({})
  const st = (name, joined, extra = {}) => Student.create({ name, rollNo: name, status: 'active', joiningDate: day(joined), ...extra })
  const hist = (s, status, d, reasonCode = '') => StudentStatusHistory.create({ studentId: s._id, status, effectiveDate: day(d), reasonCode })
  const a = await st('A', '2026-08-05', { referredBy: 'facebook' })
  const b = await st('B', '2026-08-20', { referredBy: 'Facebook' })
  const c = await st('C', '2026-09-02')
  const d = await st('D', '2026-09-15', { referredByStudent: a._id })
  const e = await st('E', '2026-10-01')
  await hist(b, 'left', '2026-09-10', 'fees')
  await hist(c, 'left', '2026-10-05', 'tutor')
  await hist(c, 'active', '2026-10-20') // came back
  await hist(d, 'leave', '2026-10-02')
  await hist(e, 'left', '2026-10-25') // before reasons: counts as unknown
  // Imported from the spreadsheet: the "left" row is dated on the joining day.
  const imp = await st('Imported', '2026-09-08')
  await StudentStatusHistory.create({ studentId: imp._id, status: 'left', effectiveDate: day('2026-09-08'), comment: 'Imported from Students Data.xlsx', reasonCode: 'unknown' })
  const imp2 = await st('Imported2', '2025-03-01')
  await StudentStatusHistory.create({ studentId: imp2._id, status: 'left', effectiveDate: day('2025-03-01') })
  r = await call(admin, 'GET', '/reports/retention?from=2026-08&to=2026-10')
  ok(r.status === 200 && r.data.months.length === 3 && r.data.from === '2026-08', 'three months', JSON.stringify(r.data?.months?.map(m => m.month)))
  const [aug, sep, oct] = r.data.months
  ok(aug.activeAtStart === 0 && aug.joins === 2 && aug.left === 0 && aug.retention === null, 'August: 2 joined, nobody to keep yet', JSON.stringify(aug))
  ok(sep.activeAtStart === 2 && sep.joins === 3 && sep.left === 1 && sep.leftByReason.fees === 1 && sep.retention === 50, 'September: 2 at start, 3 joined (one imported leaver), 1 left (fees) → 50%; the imported leaver is not a September leaver', JSON.stringify(sep))
  ok(oct.activeAtStart === 3 && oct.joins === 1 && oct.left === 2 && oct.leftByReason.tutor === 1 && oct.leftByReason.unknown === 1, 'October: on leave still counts as studying; C left (tutor) and came back; E unknown', JSON.stringify(oct))
  ok(Math.abs(oct.retention - 33.3) < 0.01, 'October keeps 33.3%', String(oct.retention))
  ok(r.data.totals.joins === 6 && r.data.totals.left === 3 && r.data.totals.leftByReason.fees === 1, 'totals', JSON.stringify(r.data.totals))
  ok(r.data.totals.leftDateUnknown === 2, 'two leavers with no real leaving date are counted apart', JSON.stringify(r.data.totals.leftDateUnknown))
  const fb = r.data.totals.sources.find(x => x.source === 'Facebook')
  ok(fb?.joins === 2 && r.data.totals.sources.some(x => x.source === 'Referred by a student' && x.joins === 1) && r.data.totals.sources.some(x => x.source === 'Not recorded'), 'sources of joins (case folded, referrals, not recorded)', JSON.stringify(r.data.totals.sources))
  ok(r.data.reasons.length === 8, 'the reason list comes with it')

  const m = monthRange({}, new Date('2026-12-02T10:00:00Z'))
  ok(m.length === 12 && m[0] === '2026-01' && m[11] === '2026-12', 'default range: the last 12 months', JSON.stringify(m))
  ok(monthRange({ from: '2026-11', to: '2026-02' }).length === 10, 'a reversed range is put the right way round')
  r = await call(tutor, 'GET', '/reports/retention')
  ok(r.status === 403, 'tutors cannot see the retention report', String(r.status))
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
