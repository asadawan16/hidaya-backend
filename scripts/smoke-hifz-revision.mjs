// Smoke test for Phase 2 D2 — the Hifz revision ladder.
//
// Covers:
//   • the ladder: strong up a rung, pass stays, weak back to daily; overrides;
//     curriculum labels → surah numbers ("Hifz N" generics are skipped)
//   • a student's approved Hifz surahs are copied in once, due over the coming week
//   • approving a Hifz permanent lesson adds its surah
//   • lessons move surahs: a classic manzil item (pass), the runner's hifzRevision
//     grades, Not good back to daily, a re-log doesn't step twice, an unknown surah joins
//   • overrides (tomorrow, daily, ladder), add by hand, remove
//   • lessons/next lists what is due; revision debt feeds the needs-attention score
//   • a student reads their own ladder only and can't change it
//   • fixes (Dec 2026): an after-midnight class counts on its shift-day (the
//     day before its calendar date); "back to the ladder" never lands in the
//     past (a seeded surah's old approval date made weeks of fake debt);
//     removing the last surah never copies the history back in
//
// Runs against a THROWAWAY database (dbName hidaya_hifz_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-hifz-revision.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import CurriculumItem from '../models/CurriculumItem.js'
import PermanentLesson from '../models/PermanentLesson.js'
import RevisionItem from '../models/RevisionItem.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { applyGrade, override, addDays, gradeOf } from '../utils/hifzLadder.js'
import { surahFromLabel } from '../utils/surahLabels.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'
import { resetHifzCache } from '../services/hifzRevision.js'
import { refreshRisk } from '../services/studentRisk.js'
import portalLessonRoutes from '../routes/portalLessonRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_hifz_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
resetHifzCache()

const app = express()
app.use(express.json())
app.use('/api/portal/lessons', portalLessonRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api/portal/lessons`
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

const T = currentShiftDate()

try {
  console.log('\nThe ladder')
  let it = { rung: 2, strength: 0.7, lastHeard: '2026-01-01' }
  let a = applyGrade(it, 'strong', T)
  ok(a.rung === 3 && a.due === addDays(T, 7) && a.lastHeard === T, 'strong: up a rung (rung 3 → 7 days)', JSON.stringify(a))
  a = applyGrade(it, 'pass', T)
  ok(a.rung === 2 && a.due === addDays(T, 4), 'pass: stays (rung 2 → 4 days)')
  a = applyGrade(it, 'weak', T)
  ok(a.rung === 0 && a.due === addDays(T, 1) && a.strength < 0.7, 'weak: straight back to daily')
  ok(applyGrade({ rung: 5 }, 'strong', T).rung === 5, 'the top rung stays the top')
  ok(gradeOf('superb') === 'strong' && gradeOf('normal') === 'pass' && gradeOf('not_good') === 'weak' && gradeOf('') === 'pass', 'lesson quality → grade')
  ok(override(it, 'tomorrow', T).due === addDays(T, 1) && override(it, 'daily', T).rung === 0 && override({ ...it, lastHeard: addDays(T, -1) }, 'ladder', T).due === addDays(T, 3), 'overrides: tomorrow, daily, back to the ladder (lastHeard + gap)')
  ok(override(it, 'ladder', T).due === T, 'back to the ladder from an old lastHeard is due today, never in the past')
  ok(surahFromLabel('Surah Yaseen') === 36 && surahFromLabel('Surah Al-Lail') === 92 && surahFromLabel('Surah Al-Inshirah') === 94 && surahFromLabel('Hifz 5') === 0, 'labels → surahs; "Hifz 5" is unknown')

  // People and curriculum
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('admin', 'admin')
  const uA = await mkUser('tutora', 'tutor')
  const tA = await TutorProfile.create({ tutorId: 'T-A', userId: uA._id, name: 'Tutor A' })
  uA.linkedTutorId = tA._id; await uA.save()
  const stUser = await mkUser('student1', 'student')
  const s1 = await Student.create({ name: 'Hafiz One', rollNo: 'HID-1', status: 'active', userId: stUser._id })
  stUser.linkedStudentId = s1._id; await stUser.save()
  const s2 = await Student.create({ name: 'Other', rollNo: 'HID-2', status: 'active' })
  // Tutor A teaches s1 (the revision endpoints are for a tutor's own students).
  const { default: ClassSlot } = await import('../models/ClassSlot.js')
  await ClassSlot.create({ studentId: s1._id, tutorId: tA._id, dayOfWeek: 1, startTime: '21:00' })
  const ci = async (label, order) => CurriculumItem.create({ track: 'hifz', type: 'surah', label, order })
  const yaseen = await ci('Surah Yaseen', 1), lail = await ci('Surah Al-Lail', 2), generic = await ci('Hifz 5', 3), mulk = await ci('Surah Mulk', 4)
  const perm = (item, status = 'approved', days = 30) => PermanentLesson.create({ studentId: s1._id, tutorId: tA._id, curriculumItemId: item._id, status, completedDate: new Date(Date.now() - days * 86400_000) })
  await perm(yaseen); await perm(lail, 'approved', 60); await perm(generic)
  const pending = await perm(mulk, 'pending_approval', 1)

  console.log('\nCopied in once')
  let r = await call(uA, 'GET', `/revision/${s1._id}`)
  ok(r.status === 200 && r.data.total === 2, 'two named surahs are on the ladder ("Hifz 5" skipped)', JSON.stringify(r.data?.total))
  ok(r.data.debtDays === 0, 'nobody starts overdue')
  const dues = [...r.data.due, ...r.data.upcoming].map(x => x.due).sort()
  ok(dues[0] === T && dues[1] === addDays(T, 1), 'due dates are spread over the coming days', JSON.stringify(dues))
  r = await call(uA, 'GET', `/revision/${s1._id}`)
  ok(r.data.total === 2 && await RevisionItem.countDocuments({ studentId: s1._id }) === 2, 'opening it again copies nothing twice')

  console.log('\nApproval adds the surah')
  r = await call(admin, 'POST', `/permanent/${pending._id}/approve`, {})
  ok(r.status === 200, 'admin approves Surah Mulk', String(r.status))
  const mulkItem = await RevisionItem.findOne({ studentId: s1._id, n: 67 }).lean()
  ok(mulkItem?.source === 'permanent' && mulkItem.due === addDays(T, 1) && mulkItem.rung === 0, 'Mulk joins the ladder on rung 0, due tomorrow', JSON.stringify(mulkItem))

  console.log('\nLessons move surahs')
  const lesson = (body) => call(uA, 'POST', '/', { studentId: s1._id, tutorId: tA._id, date: `${T}T00:00:00.000Z`, ...body })
  r = await lesson({ items: [{ curriculumItemId: yaseen._id, portion: 'manzil' }] })
  ok(r.status === 201 || r.status === 200, 'a classic lesson with Yaseen as manzil', String(r.status))
  const y1 = await RevisionItem.findOne({ studentId: s1._id, n: 36 }).lean()
  ok(y1.lastHeard === T && y1.rung === 0 && y1.due === addDays(T, 1) && y1.lastGrade === 'pass' && y1.timesHeard === 1, 'heard today, pass: stays on rung 0, back tomorrow', JSON.stringify(y1))
  const firstEntry = r.data?._id
  r = await lesson({ items: [{ ref: { kind: 'quran', surah: 2, ayahFrom: 1, ayahTo: 5 }, quality: 'good' }], hifzRevision: [{ n: 92, grade: 'strong' }, { n: 112, grade: 'pass' }, { n: 999, grade: 'strong' }] })
  ok(r.status === 201 || r.status === 200, 'a structured lesson with the runner\'s Hifz revision grades', JSON.stringify(r.data).slice(0, 160))
  const l1 = await RevisionItem.findOne({ studentId: s1._id, n: 92 }).lean()
  ok(l1.rung === 1 && l1.due === addDays(T, 2) && l1.lastGrade === 'strong', 'Al-Lail strong: rung 1, back in 2 days', JSON.stringify(l1))
  const ikhlas = await RevisionItem.findOne({ studentId: s1._id, n: 112 }).lean()
  ok(ikhlas?.source === 'lesson' && ikhlas.lastHeard === T, 'a revised surah not on the ladder joins it')
  ok(!(await RevisionItem.exists({ studentId: s1._id, n: 999 })), 'an impossible surah is dropped')
  const entryId = r.data?._id
  // Re-log the same lesson (the one-lesson-per-class update path) — no double step.
  const LessonEntry = (await import('../models/LessonEntry.js')).default
  const { hearRevision } = await import('../services/hifzRevision.js')
  await hearRevision(await LessonEntry.findById(entryId))
  ok((await RevisionItem.findOne({ studentId: s1._id, n: 92 }).lean()).rung === 1, 're-logging the same lesson does not step it twice')
  r = await lesson({ items: [{ ref: { kind: 'quran', surah: 92, ayahFrom: 1, ayahTo: 21 }, portion: 'sabqi', quality: 'not_good' }] })
  const l2 = await RevisionItem.findOne({ studentId: s1._id, n: 92 }).lean()
  ok(l2.rung === 0 && l2.lastGrade === 'weak' && l2.due === addDays(T, 1), 'a structured sabqi read Not good: back to daily', JSON.stringify(l2))
  ok(firstEntry, 'lessons saved')

  console.log('\nOverrides and the list')
  const y = await RevisionItem.findOne({ studentId: s1._id, n: 36 }).lean()
  r = await call(uA, 'PATCH', `/revision/${s1._id}/${y._id}`, { override: 'today' })
  ok(r.status === 200 && r.data.due.some(x => x.n === 36 && x.override === 'today'), 'Yaseen: due today', JSON.stringify(r.data?.due?.map(x => x.n)))
  r = await call(uA, 'PATCH', `/revision/${s1._id}/${y._id}`, { override: 'ladder' })
  ok(r.data.upcoming.some(x => x.n === 36 && x.due === addDays(T, 1)), 'back to the ladder (lastHeard + 1 day)')
  r = await call(uA, 'PATCH', `/revision/${s1._id}/${y._id}`, { override: 'sometime' })
  ok(r.status === 400, 'an unknown override is refused')
  r = await call(uA, 'POST', `/revision/${s1._id}`, { n: 18 })
  ok(r.status === 201 && r.data.due.some(x => x.n === 18 && x.name === 'Al-Kahf'), 'Al-Kahf added by hand, due today')
  const kahf = await RevisionItem.findOne({ studentId: s1._id, n: 18 }).lean()
  r = await call(uA, 'DELETE', `/revision/${s1._id}/${kahf._id}`)
  ok(r.status === 200 && !r.data.due.some(x => x.n === 18), 'and removed')

  r = await call(uA, 'GET', `/next/${s1._id}`)
  ok(r.status === 200 && Array.isArray(r.data.hifzRevision) && r.data.hifzRevision.every(x => x.dueToday), "the class runner's next lists what is due today", JSON.stringify(r.data?.hifzRevision?.map(x => x.n)))

  console.log('\nRevision debt and needs attention')
  await RevisionItem.updateOne({ studentId: s1._id, n: 67 }, { $set: { due: addDays(T, -6) } })
  r = await call(uA, 'GET', `/revision/${s1._id}`)
  ok(r.data.debtDays === 6 && r.data.due[0].n === 67 && r.data.due[0].overdueDays === 6, 'six days overdue, latest first', JSON.stringify(r.data?.due?.[0]))
  const risk = await refreshRisk(s1._id, { notify: false })
  ok(risk.signals.some(s => /Hifz revision 6 days overdue/.test(s)), 'the needs-attention score names the revision debt', JSON.stringify(risk))

  console.log('\nAfter-midnight classes count on their shift-day')
  const { default: ClassSession } = await import('../models/ClassSession.js')
  const { default: StudentLessonState } = await import('../models/StudentLessonState.js')
  const fakeEntry = (extra) => ({ _id: new mongoose.Types.ObjectId(), studentId: s1._id, items: [], date: new Date(`${addDays(T, 1)}T00:00:00.000Z`), ...extra })
  await hearRevision(fakeEntry({ classStart: '01:00', hifzRevision: [{ n: 36, grade: 'pass' }] }))
  let yy = await RevisionItem.findOne({ studentId: s1._id, n: 36 }).lean()
  ok(yy.lastHeard === T && yy.due === addDays(T, 1), 'a 01:00 class stored on the next calendar day is heard on today\'s shift', JSON.stringify(yy))
  const night = await ClassSession.create({ studentId: s1._id, tutorId: tA._id, date: new Date(`${T}T00:00:00.000Z`), scheduledStart: '02:30', scheduledEnd: '03:00', status: 'completed' })
  await hearRevision(fakeEntry({ date: new Date(`${T}T00:00:00.000Z`), sessionId: night._id, hifzRevision: [{ n: 92, grade: 'pass' }] }))
  const ll = await RevisionItem.findOne({ studentId: s1._id, n: 92 }).lean()
  ok(ll.lastHeard === addDays(T, -1), 'no classStart: the class\'s own start time decides (02:30 → the shift before)', JSON.stringify(ll))
  await hearRevision(fakeEntry({ date: new Date(`${T}T00:00:00.000Z`), classStart: '21:00', hifzRevision: [{ n: 112, grade: 'pass' }] }))
  ok((await RevisionItem.findOne({ studentId: s1._id, n: 112 }).lean()).lastHeard === T, 'an evening class stays on its own day')

  console.log('\nSeeded surahs: no fake debt, and copied in once')
  const s3 = await Student.create({ name: 'Old Hafiz', rollNo: 'HID-3', status: 'active' })
  await ClassSlot.create({ studentId: s3._id, tutorId: tA._id, dayOfWeek: 2, startTime: '21:00' })
  await PermanentLesson.create({ studentId: s3._id, tutorId: tA._id, curriculumItemId: yaseen._id, status: 'approved', completedDate: new Date(Date.now() - 90 * 86400_000) })
  r = await call(uA, 'GET', `/revision/${s3._id}`)
  const seeded = [...r.data.due, ...r.data.upcoming][0]
  ok(r.data.total === 1 && seeded?.lastHeard < T && r.data.debtDays === 0, 'an old surah is copied in with its approval date, nothing overdue', JSON.stringify(seeded))
  r = await call(uA, 'PATCH', `/revision/${s3._id}/${seeded.id}`, { override: 'ladder' })
  ok(r.status === 200 && r.data.debtDays === 0 && r.data.due.some(x => x.n === 36 && x.due === T), '"back to the ladder" on it: due today, not 89 days overdue', JSON.stringify(r.data?.due))
  ok((await StudentLessonState.findOne({ studentId: s3._id }).lean())?.hifzSeededAt, 'the copy is recorded on the student')
  r = await call(uA, 'DELETE', `/revision/${s3._id}/${seeded.id}`)
  r = await call(uA, 'GET', `/revision/${s3._id}`)
  ok(r.status === 200 && r.data.total === 0, 'removing the last surah: opening it again copies nothing back', JSON.stringify(r.data?.total))

  console.log('\nWho can see and change it')
  r = await call(stUser, 'GET', `/revision/${s1._id}`)
  ok(r.status === 200 && r.data.total >= 4, 'the student reads their own ladder')
  r = await call(stUser, 'GET', `/revision/${s2._id}`)
  ok(r.status === 403, "but not someone else's", String(r.status))
  r = await call(stUser, 'PATCH', `/revision/${s1._id}/${y._id}`, { override: 'today' })
  ok(r.status === 403, "and can't change it", String(r.status))
  r = await call(admin, 'GET', `/revision/${s2._id}`)
  ok(r.status === 200 && r.data.total === 0 && r.data.due.length === 0, 'a student with no Hifz has an empty ladder')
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
