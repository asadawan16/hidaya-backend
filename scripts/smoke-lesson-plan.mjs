// Smoke test for the lesson setup (Dec 2026 client feedback):
//   - pure helpers: reading orders, Quran/Qaida portions, keys, legacy "2:211-2:221" parsing
//   - setup: first time by the tutor, afterwards only lesson.plan; validation
//   - planned lessons continue from where the student is; a Not good / Not
//     learnt / "Repeat next class" portion comes back; repeats don't move the place
//   - Nazra and Hifz keep separate places
//   - change requests: create → approve (perLesson changes) / reject; notifications
//   - revision: the last three lessons; older portions on the ladder (due, grades, graduation)
//   - the setup gate on the API (lesson.log first time, lesson.plan after) and suggestions
//
// Runs against a THROWAWAY database (dbName hidaya_lesson_plan_smoke) and drops it.
// Run: node scripts/smoke-lesson-plan.mjs
import 'dotenv/config'
import mongoose from 'mongoose'
import express from 'express'
import jwt from 'jsonwebtoken'
import LessonEntry from '../models/LessonEntry.js'
import StudentLessonState from '../models/StudentLessonState.js'
import PortionRevision from '../models/PortionRevision.js'
import LessonPlanRequest from '../models/LessonPlanRequest.js'
import Notification from '../models/Notification.js'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import CurriculumItem from '../models/CurriculumItem.js'
import portalLessonRoutes from '../routes/portalLessonRoutes.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { EXPORT_COLLECTIONS } from '../config/dataExport.js'
import { prepareLesson, afterLessonSaved, nextLesson } from '../services/lessonFlow.js'
import { subjectForecasts, quranForecast } from '../services/lessonSummary.js'
import ClassSlot from '../models/ClassSlot.js'
import * as P from '../services/lessonPlan.js'
import { addDays } from '../utils/hifzLadder.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

console.log('\nReading order and portions (pure)')
ok(JSON.stringify(P.nextInOrder('mushaf', 1, 7)) === '{"surah":2,"ayah":1}', 'mushaf: after Al-Fatihah 7 comes Al-Baqarah 1')
ok(JSON.stringify(P.nextInOrder('reverse_surahs', 114, 6)) === '{"surah":113,"ayah":1}', 'reverse: after An-Nas comes Al-Falaq 1')
ok(JSON.stringify(P.nextInOrder('amma_first', 114, 6)) === '{"surah":1,"ayah":1}' && P.nextInOrder('amma_first', 77, 50) === null, 'Juz Amma first: An-Nas → Al-Fatihah; the end of 77 is the end')
ok(P.nextInOrder('mushaf', 114, 6) === null && P.nextInOrder('mushaf', 1, 9) === null, 'the end of the Quran, and an ayah that does not exist → null')
let ref = P.quranPortion('nazra', 'mushaf', { surah: 2, ayah: 284 }, 5)
ok(ref.surah === 2 && ref.ayahFrom === 284 && ref.surahTo === 3 && ref.ayahTo === 2, 'Nazra runs on into the next surah (2:284 + 5 → 3:2)', ref)
ref = P.quranPortion('hifz', 'reverse_surahs', { surah: 112, ayah: 2 }, 5)
ok(ref.surah === 112 && ref.ayahTo === 4 && !ref.surahTo, 'Hifz stops at the end of the surah (112:2 + 5 → 112:4)', ref)
ref = P.quranPortion('nazra', 'amma_first', { surah: 114, ayah: 4 }, 5)
ok(ref.ayahTo === 6 && !ref.surahTo, 'Juz Amma first never joins An-Nas to Al-Fatihah', ref)
ok(JSON.stringify(P.nextQaidaLine({ lesson: 1, page: 1, line: 2 })) === '{"lesson":1,"page":1,"line":3}', 'Qaida: next line on the page')
ok(JSON.stringify(P.nextQaidaLine({ lesson: 1, page: 1, line: 5 })) === '{"lesson":2,"page":1,"line":1}', 'Qaida: after the last line of the last page comes the next lesson')
ref = P.qaidaPortion({ lesson: 1, page: 1, line: 4 }, 4)
ok(ref.lineFrom === 4 && ref.lineTo === 5, 'a Qaida lesson never runs onto the next page', ref)
ok(P.portionKey({ kind: 'quran', surah: 2, ayahFrom: 5, ayahTo: 9 }) === 'q:2:5-2:9' && P.portionKey({ kind: 'qaida', qaidaLesson: 4, qaidaPage: 2, lineFrom: 1, lineTo: 3 }) === 'k:4:2:1-3', 'portion keys')
let parsed = P.parseAyahText('para 6, 5:14 - 5:28')
ok(parsed.surah === 5 && parsed.ayahFrom === 14 && parsed.ayahTo === 28, 'legacy "para 6, 5:14 - 5:28" is read', parsed)
parsed = P.parseAyahText('48:1  48:29')
ok(parsed.surah === 48 && parsed.ayahTo === 29, 'legacy "48:1  48:29" is read', parsed)
ok(P.parseAyahText('class missed') === null && P.parseAyahText('9:999') === null, 'nonsense and ayahs that do not exist → null')

console.log('\nPermissions and backup')
ok(['super_admin', 'admin', 'principal', 'qci'].every(r => DEFAULT_ROLE_PERMISSIONS[r].includes('lesson.plan')), 'lesson.plan: super admin, admin, principal, QCI')
ok(!DEFAULT_ROLE_PERMISSIONS.tutor.includes('lesson.plan') && !DEFAULT_ROLE_PERMISSIONS.student.includes('lesson.plan'), 'not tutors or students')
const exported = new Set(EXPORT_COLLECTIONS.map(c => c.model.modelName))
ok(exported.has('PortionRevision') && exported.has('LessonPlanRequest'), 'the two new models are backed up')

const SMOKE_DB = 'hidaya_lesson_plan_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) { console.error(`Refusing to run against "${mongoose.connection.name}"`); process.exit(1) }
await mongoose.connection.dropDatabase()
await Promise.all([StudentLessonState.init(), PortionRevision.init(), User.init(), Role.init()])

const app = express()
app.use(express.json())
app.use('/api/portal/lessons', portalLessonRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`
const tokenFor = (u) => jwt.sign({ id: u._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '1h' })
async function http(method, path, { user, body } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${tokenFor(user)}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}

const day = currentShiftDate()
let dateN = 0
// One saved lesson, as completeSession would save it.
async function saveLesson(studentId, tutorId, items, extra = {}) {
  const fields = await prepareLesson({ schemaVersion: 2, items, ...extra }, {})
  dateN++
  const entry = await LessonEntry.create({ studentId, tutorId, date: new Date(Date.parse(`${day}T00:00:00Z`) - (100 - dateN) * 86400_000), ...fields })
  await afterLessonSaved(entry, { isNew: true })
  return entry
}

try {
  const roles = {}
  for (const key of ['super_admin', 'admin', 'qci', 'tutor']) roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  const mkUser = (name, role, extra = {}) => User.create({ email: `${name.toLowerCase().replace(/\W+/g, '')}@smoke.test`, password: 'Smoke@123', displayName: name, roles: [roles[role]._id], status: 'active', ...extra })
  const admin = await mkUser('Ayesha Admin', 'admin')
  const qci = await mkUser('Qasim QCI', 'qci')
  const tUser = await mkUser('Sana Tutor', 'tutor')
  const tutor = await TutorProfile.create({ tutorId: 'T01', userId: tUser._id, name: 'Sana Tutor' })
  await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })
  const amna = await Student.create({ rollNo: 'HID601', name: 'Amna Nazra', status: 'active', courseLabels: ['nazra'] })
  const bilal = await Student.create({ rollNo: 'HID602', name: 'Bilal Qaida', status: 'active', courseLabels: ['qaida'] })
  const huda = await Student.create({ rollNo: 'HID603', name: 'Huda Hifz', status: 'active', courseLabels: ['hifz', 'nazra'] })
  const tahzeeb = await Student.create({ rollNo: 'HID604', name: 'Tahzeeb Old', status: 'active' })

  console.log('\nSuggestions from old lessons (typed by hand)')
  const nazraItem = await CurriculumItem.create({ track: 'quran', type: 'para', label: 'Para 1', order: 1 })
  for (const [i, a] of ['2:1-2:5', '2:6-2:10', 'para 1, 2:11 - 2:16'].entries()) {
    await LessonEntry.create({ studentId: tahzeeb._id, tutorId: tutor._id, date: new Date(Date.now() - (5 - i) * 86400_000), items: [{ curriculumItemId: nazraItem._id, ayah: a }] })
  }
  let r = await http('GET', `/portal/lessons/plan/${tahzeeb._id}`, { user: tUser })
  ok(r.status === 200 && r.data.plan.setup === false && r.data.suggestion, 'no setup yet → the form gets suggestions', r.data)
  const sg = r.data.suggestion?.subjects?.nazra
  ok(sg?.on === true && sg.perLesson === 5 && sg.start?.surah === 2 && sg.start?.ayah === 17, 'Nazra on, 5 ayahs a lesson, continue from Al-Baqarah 17', sg)

  console.log('\nSetup: first time by the tutor, then only lesson.plan')
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 0, start: { surah: 2, ayah: 1 } } } } })
  ok(r.status === 400, 'a lesson of 0 ayahs is refused', r.data)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 5, start: { surah: 2, ayah: 300 } } } } })
  ok(r.status === 400, 'an ayah that does not exist is refused', r.data)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: tUser, body: { subjects: {} } })
  ok(r.status === 400, 'no subject switched on is refused (unless "No reading lessons")', r.data)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 5, start: { surah: 2, ayah: 1 } } } } })
  ok(r.status === 200 && r.data.plan.setup && r.data.plan.subjects.nazra.perLesson === 5 && r.data.plan.subjects.nazra.order === 'mushaf', 'the tutor sets Nazra: 5 ayahs from Al-Baqarah 1', r.data)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 9, start: { surah: 2, ayah: 1 } } } } })
  ok(r.status === 403 && r.data.code === 'already_setup', 'the tutor cannot change it afterwards', r.data)
  ok((await http('DELETE', `/portal/lessons/plan/${amna._id}`, { user: tUser })).status === 403, 'nor reset it')

  console.log('\nPlanned lessons continue from where the student is')
  let next = await nextLesson(amna._id)
  let pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl && pl.ref.surah === 2 && pl.ref.ayahFrom === 1 && pl.ref.ayahTo === 5 && !pl.repeat && pl.unit === 'ayahs', 'first planned lesson: Al-Baqarah 1 to 5', pl)
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: pl.ref, quality: 'good' }])
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.ref.ayahFrom === 6 && pl.ref.ayahTo === 10 && !pl.repeat, 'after a good lesson: Al-Baqarah 6 to 10', pl)

  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: pl.ref, quality: 'not_learnt' }])
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.repeat && pl.reason === 'not_learnt' && pl.ref.ayahFrom === 6 && pl.ref.ayahTo === 10, 'Not learnt → the same lesson again', pl)
  const repeated = await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: pl.ref, quality: 'not_good' }])
  ok(repeated.items[0].repeat === true, 'the server marks it a repeat')
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.repeat && pl.reason === 'not_good' && pl.ref.ayahFrom === 6, 'Not good again → again', pl)
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: pl.ref, quality: 'good', repeatNext: true }])
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.repeat && pl.reason === 'repeat_next', '"Repeat next class" brings it back even when it went well', pl)
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: pl.ref, quality: 'excellent' }])
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(!pl.repeat && pl.ref.ayahFrom === 11 && pl.ref.ayahTo === 15, 'learnt → moves on to 11 to 15 (repeats never moved the place)', pl)
  // The tutor stopped early: 11 to 13 only.
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { ...pl.ref, ayahTo: 13 }, quality: 'good' }])
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.ref.ayahFrom === 14 && pl.ref.ayahTo === 18, 'stopped early at 13 → the next lesson starts at 14', pl)
  ok(next.plan.setup && next.plan.subjects.nazra.on && !next.plan.subjects.qaida.on, 'nextLesson carries the setup')

  console.log('\nThe tutor reads as far as the student can; the place only goes forward')
  const zara = await Student.create({ rollNo: 'HID605', name: 'Zara Forward', status: 'active', courseLabels: ['nazra'] })
  r = await http('PUT', `/portal/lessons/plan/${zara._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 5, start: { surah: 1, ayah: 1 } } } } })
  ok(r.status === 200, 'Zara: Nazra, usually 5 ayahs, from Al-Fatihah 1')
  let zp = (await nextLesson(zara._id)).planned.find(p => p.subject === 'nazra')
  // Read much further than usual: Al-Fatihah 1 to Al-Baqarah 12.
  await saveLesson(zara._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 1, ayahFrom: 1, surahTo: 2, ayahTo: 12 }, quality: 'good' }])
  zp = (await nextLesson(zara._id)).planned.find(p => p.subject === 'nazra')
  ok(zp.ref.surah === 2 && zp.ref.ayahFrom === 13 && zp.ref.ayahTo === 17 && !zp.repeat, 'a longer lesson moves the place further: next starts at Al-Baqarah 13 (5 suggested)', zp)
  // An earlier, shorter portion logged later never moves the place back.
  await saveLesson(zara._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 1, ayahTo: 4 }, quality: 'good' }])
  zp = (await nextLesson(zara._id)).planned.find(p => p.subject === 'nazra')
  ok(zp.ref.surah === 2 && zp.ref.ayahFrom === 13, 'an earlier portion logged later does not move it backwards', zp)
  // A Not good lesson still repeats; reading the repeat further moves the place on.
  await saveLesson(zara._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 13, ayahTo: 20 }, quality: 'not_good' }])
  zp = (await nextLesson(zara._id)).planned.find(p => p.subject === 'nazra')
  ok(zp.repeat && zp.ref.ayahFrom === 13 && zp.ref.ayahTo === 20, 'Not good → the same (longer) lesson again', zp)
  await saveLesson(zara._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 13, ayahTo: 25 }, quality: 'good' }])
  zp = (await nextLesson(zara._id)).planned.find(p => p.subject === 'nazra')
  ok(!zp.repeat && zp.ref.ayahFrom === 26, 'the repeat was read on to 25 → the next lesson starts at 26', zp)

  console.log('\nRevision: the last three lessons and the older-lesson ladder')
  const rv = next.revision.find(x => x.subject === 'nazra')
  ok(rv && rv.recent.length === 3, 'three recent lessons to read again', rv)
  ok(rv.recent.map(x => x.ref.ayahFrom).join(',') === '1,6,11', 'oldest first, each portion once (repeats are not new lessons)', rv?.recent)
  const ladder = await PortionRevision.find({ studentId: amna._id }).sort({ 'ref.ayahFrom': 1 }).lean()
  ok(ladder.length === 3 && ladder.map(l => l.key).join(',') === 'q:2:1-2:5,q:2:6-2:10,q:2:11-2:13' && ladder.every(l => l.rung === 3 && l.due === addDays(day, 7)), 'each learnt portion joins the ladder, first due in 7 days (Not learnt ones wait)', ladder.map(l => [l.key, l.rung, l.due]))
  await PortionRevision.updateOne({ studentId: amna._id, key: 'q:2:1-2:5' }, { $set: { due: addDays(day, -3) } })
  // Two more lessons, so 2:1-5 drops out of the last three.
  for (const [a, b] of [[14, 18], [19, 23]]) await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: a, ayahTo: b }, quality: 'good' }])
  next = await nextLesson(amna._id)
  const rv2 = next.revision.find(x => x.subject === 'nazra')
  ok(rv2.older.length === 1 && rv2.older[0].key === 'q:2:1-2:5' && rv2.older[0].overdue, 'an older lesson that is due shows, marked overdue', rv2)
  ok(!rv2.recent.some(x => x.key === 'q:2:1-2:5'), 'and is not also in the recent three')
  const graded = await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 24, ayahTo: 28 }, quality: 'good' }], { portionRevision: [{ key: 'q:2:1-2:5', grade: 'strong' }, { key: 'bad key', grade: 'strong' }] })
  ok(graded.portionRevision.length === 1, 'only real portion keys are kept')
  let item = await PortionRevision.findOne({ studentId: amna._id, key: 'q:2:1-2:5' }).lean()
  ok(item.rung === 4 && item.due === addDays(day, 14) && item.timesHeard === 1 && item.lastGrade === 'strong', 'Strong → up a rung (next in 14 days)', item)
  await afterLessonSaved(graded, { isNew: false })
  item = await PortionRevision.findOne({ studentId: amna._id, key: 'q:2:1-2:5' }).lean()
  ok(item.rung === 4 && item.timesHeard === 1, 're-logging the same lesson does not move it twice')
  await PortionRevision.updateOne({ _id: item._id }, { $set: { rung: 5 } })
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 29, ayahTo: 33 }, quality: 'good' }], { portionRevision: [{ key: 'q:2:1-2:5', grade: 'strong' }] })
  item = await PortionRevision.findOne({ studentId: amna._id, key: 'q:2:1-2:5' }).lean()
  ok(item.graduatedAt, 'Strong at the top rung → graduated, no longer comes back')
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 2, ayahFrom: 34, ayahTo: 38 }, quality: 'good' }], { portionRevision: [{ key: 'q:2:6-2:10', grade: 'weak' }] })
  item = await PortionRevision.findOne({ studentId: amna._id, key: 'q:2:6-2:10' }).lean()
  ok(item.rung === 0 && item.due === addDays(day, 1), 'Weak → back to the first rung (tomorrow)', item)

  console.log('\nQaida and Hifz')
  r = await http('PUT', `/portal/lessons/plan/${bilal._id}`, { user: tUser, body: { subjects: { qaida: { on: true, perLesson: 3, start: { lesson: 2, page: 1, line: 12 } } } } })
  ok(r.status === 200 && r.data.plan.subjects.qaida.unit === 'lines', 'Qaida set up in lines', r.data)
  next = await nextLesson(bilal._id)
  pl = next.planned.find(p => p.subject === 'qaida')
  ok(pl.ref.qaidaLesson === 2 && pl.ref.lineFrom === 12 && pl.ref.lineTo === 13, 'Qaida lesson 2 page 1, lines 12 to 13 (the page ends at 13)', pl)
  await saveLesson(bilal._id, tutor._id, [{ subject: 'qaida', ref: pl.ref, quality: 'good' }])
  next = await nextLesson(bilal._id)
  pl = next.planned.find(p => p.subject === 'qaida')
  ok(pl.ref.qaidaLesson === 3 && pl.ref.qaidaPage === 1 && pl.ref.lineFrom === 1 && pl.ref.lineTo === 3, 'then the next lesson: Qaida 3, lines 1 to 3', pl)

  r = await http('PUT', `/portal/lessons/plan/${huda._id}`, { user: tUser, body: { subjects: { nazra: { on: true, perLesson: 4, start: { surah: 18, ayah: 1 } }, hifz: { on: true, perLesson: 3, start: { surah: 114, ayah: 1 } } } } })
  ok(r.status === 200 && r.data.plan.subjects.hifz.order === 'reverse_surahs', 'Hifz defaults to An-Nas backwards', r.data)
  next = await nextLesson(huda._id)
  const hz = next.planned.find(p => p.subject === 'hifz'), nz = next.planned.find(p => p.subject === 'nazra')
  ok(hz.ref.surah === 114 && hz.ref.ayahTo === 3 && nz.ref.surah === 18 && nz.ref.ayahTo === 4, 'Nazra and Hifz each have their own lesson', [hz.ref, nz.ref])
  await saveLesson(huda._id, tutor._id, [{ subject: 'hifz', portion: 'new', ref: hz.ref, quality: 'good' }, { subject: 'nazra', ref: nz.ref, quality: 'good' }])
  await saveLesson(huda._id, tutor._id, [{ subject: 'hifz', portion: 'new', ref: { kind: 'quran', surah: 114, ayahFrom: 4, ayahTo: 6 }, quality: 'good' }])
  next = await nextLesson(huda._id)
  ok(next.planned.find(p => p.subject === 'hifz').ref.surah === 113 && next.planned.find(p => p.subject === 'nazra').ref.ayahFrom === 5, 'Hifz moves to Al-Falaq while Nazra carries on at Al-Kahf 5', next.planned)
  const st = await StudentLessonState.findOne({ studentId: huda._id }).lean()
  ok(st.hifz?.surah === 114 && st.hifz?.ayah === 6 && st.quran?.surah === 18 && st.quran?.ayah === 4, 'continue-from is kept per subject', [st.hifz, st.quran])
  ok(!(await PortionRevision.exists({ studentId: huda._id, subject: 'hifz' })), 'Hifz uses its surah ladder, not the portion ladder')

  console.log('\nForecast per subject: the setup\'s pace until lessons can be measured')
  for (const d of [1, 3, 5]) await ClassSlot.create({ studentId: bilal._id, tutorId: tutor._id, dayOfWeek: d, startTime: '20:00' })
  let fc = await subjectForecasts(bilal._id)
  const qf = fc.find(f => f.subject === 'qaida')
  ok(qf && qf.unit === 'lines' && qf.basis === 'plan' && qf.enough && qf.pace.amountPerWeek === 9 && qf.forecast?.date, 'Qaida student: 3 lines x 3 classes a week, from the setup', qf)
  ok(qf?.position?.startsWith('Qaida lesson 2') && qf.remaining > 0 && qf.remaining < qf.total, 'counted from where the student is now', qf)
  for (const d of [2, 4]) await ClassSlot.create({ studentId: huda._id, tutorId: tutor._id, dayOfWeek: d, startTime: '21:00' })
  fc = await subjectForecasts(huda._id)
  const hf = fc.find(f => f.subject === 'hifz'), nf = fc.find(f => f.subject === 'nazra')
  ok(hf && hf.basis === 'plan' && hf.forecast && hf.position === 'An-Nas 6', 'Hifz forecast from the setup', hf)
  ok(nf && nf.basis === 'plan' && nf.forecast && nf.pace.classesPerWeek === 2, 'Nazra forecast from the setup (2 classes a week), not "not enough lessons"', nf)
  const qq = await quranForecast(huda._id)
  ok(qq.basis === 'plan' && qq.enough === true, 'the Quran forecast card uses the setup too', { basis: qq.basis, enough: qq.enough, reason: qq.reason })

  console.log('\nAsking to change the amount per lesson')
  r = await http('POST', `/portal/lessons/plan/${amna._id}/requests`, { user: tUser, body: { subject: 'qaida', to: 4 } })
  ok(r.status === 400, 'a subject not in the setup is refused', r.data)
  r = await http('POST', `/portal/lessons/plan/${amna._id}/requests`, { user: tUser, body: { subject: 'nazra', to: 8, reason: 'Reads fluently now' } })
  ok(r.status === 201 && r.data.from === 5 && r.data.to === 8 && r.data.status === 'pending', 'the tutor asks 5 → 8 ayahs', r.data)
  const reqId = r.data.id
  ok((await http('POST', `/portal/lessons/plan/${amna._id}/requests`, { user: tUser, body: { subject: 'nazra', to: 7 } })).status === 409, 'one waiting request per subject')
  const told = await Notification.find({ type: 'lesson_plan_request' }).lean()
  ok(told.some(n => String(n.userId) === String(admin._id)) && told.some(n => String(n.userId) === String(qci._id)) && !told.some(n => String(n.userId) === String(tUser._id)), 'admins and QCI are told, not the tutor', told.map(n => String(n.userId)))
  ok((await http('POST', `/portal/lessons/plan-requests/${reqId}/approve`, { user: tUser })).status === 403, 'a tutor cannot approve')
  r = await http('GET', '/portal/lessons/plan-requests', { user: qci })
  ok(r.status === 200 && r.data.requests.length === 1 && r.data.requests[0].studentName === 'Amna Nazra', 'QCI sees the waiting request', r.data)
  r = await http('POST', `/portal/lessons/plan-requests/${reqId}/approve`, { user: qci, body: { note: 'Go ahead' } })
  ok(r.status === 200 && r.data.status === 'approved', 'QCI approves', r.data)
  ok((await http('POST', `/portal/lessons/plan-requests/${reqId}/reject`, { user: admin })).status === 409, 'a request is decided once')
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.perLesson === 8 && pl.ref.ayahFrom === 39 && pl.ref.ayahTo === 46, 'the next lesson is 8 ayahs, carrying on from 39', pl)
  const decided = await Notification.find({ type: 'lesson_plan_decided' }).lean()
  ok(decided.some(n => String(n.userId) === String(tUser._id)) && decided.some(n => String(n.userId) === String(admin._id)) && !decided.some(n => String(n.userId) === String(qci._id)), 'the tutor and the other approvers are told (not the one who approved)', decided.map(n => String(n.userId)))
  r = await http('POST', `/portal/lessons/plan/${amna._id}/requests`, { user: tUser, body: { subject: 'nazra', to: 3 } })
  ok(r.status === 201, 'asking for fewer is allowed too')
  r = await http('POST', `/portal/lessons/plan-requests/${r.data.id}/reject`, { user: admin, body: { note: 'Keep 8 for now' } })
  ok(r.status === 200 && r.data.status === 'rejected', 'admin rejects')
  next = await nextLesson(amna._id)
  ok(next.planned.find(p => p.subject === 'nazra').perLesson === 8, 'a rejected request changes nothing')

  console.log('\nThe office changes or resets the setup')
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: admin, body: { subjects: { nazra: { on: true, perLesson: 8, start: { surah: 3, ayah: 1 } } } } })
  ok(r.status === 200, 'admin moves the start to Aal-Imran 1')
  next = await nextLesson(amna._id)
  pl = next.planned.find(p => p.subject === 'nazra')
  ok(pl.ref.surah === 3 && pl.ref.ayahFrom === 1, 'a new start wins over older lessons', pl)

  console.log('\nCount lessons from a date (the Lesson setup page)')
  const isoDay = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10)
  await saveLesson(amna._id, tutor._id, [{ subject: 'nazra', ref: { kind: 'quran', surah: 3, ayahFrom: 1, ayahTo: 8 }, quality: 'good' }])
  pl = (await nextLesson(amna._id)).planned.find(p => p.subject === 'nazra')
  ok(pl.ref.surah === 3 && pl.ref.ayahFrom === 9, 'a lesson after the new start moves the student on (Aal-Imran 9)', pl)
  const startBody = (from) => ({ subjects: { nazra: { on: true, perLesson: 8, start: { surah: 3, ayah: 1 } } }, from })
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: admin, body: startBody(isoDay(10)) })
  ok(r.status === 200, 'admin saves the same start, counting from a date ahead')
  pl = (await nextLesson(amna._id)).planned.find(p => p.subject === 'nazra')
  ok(pl.ref.surah === 3 && pl.ref.ayahFrom === 1, 'until that date the student stays on the start (the lesson already saved is ignored)', pl)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: admin, body: startBody(isoDay(-5)) })
  pl = (await nextLesson(amna._id)).planned.find(p => p.subject === 'nazra')
  ok(r.status === 200 && pl.ref.ayahFrom === 9, 'counting from 5 days ago: lessons saved since then move the student on', pl)
  const fromState = await StudentLessonState.findOne({ studentId: amna._id }).lean()
  ok(fromState.plan.nazra.startAt.toISOString() === `${isoDay(-5)}T02:00:00.000Z`, 'the date counts from 7 AM PKT, the start of that shift', fromState.plan.nazra.startAt)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: admin, body: startBody('2026-02-30') })
  ok(r.status === 400, 'a date that does not exist is refused', r.data)
  r = await http('PUT', `/portal/lessons/plan/${amna._id}`, { user: admin, body: startBody(isoDay(200)) })
  ok(r.status === 400, 'a date more than 90 days ahead is refused', r.data)

  console.log('\nEvery student on one page')
  r = await http('GET', '/portal/lessons/plans', { user: admin })
  const activeCount = await Student.countDocuments({ status: 'active' })
  ok(r.status === 200 && r.data.counts.all === activeCount && r.data.rows.length === activeCount, 'admin lists every active student', r.data?.counts)
  const amnaRow = r.data.rows.find(x => x.rollNo === 'HID601')
  ok(amnaRow?.plan.setup && / 9 to 16$/.test(amnaRow.next.nazra?.label || '') && amnaRow.next.nazra.label.includes('Imran'), 'a set-up student shows the next lesson', amnaRow?.next)
  ok(amnaRow?.tutors.length === 0 && /Imran 1 to 8$/.test(amnaRow.lastLesson?.text || ''), 'the last lesson on record is shown', amnaRow?.lastLesson)
  r = await http('GET', `/portal/lessons/plans?status=not_set`, { user: admin })
  ok(r.status === 200 && r.data.rows.every(x => !x.plan.setup) && r.data.counts.not_set === r.data.rows.length, '"Not set up" lists only students without a setup', r.data?.counts)
  r = await http('GET', '/portal/lessons/plans?q=hid60', { user: admin })
  const byRoll = r.data?.rows?.length
  r = await http('GET', '/portal/lessons/plans?q=amna', { user: admin })
  ok(byRoll === activeCount && r.data.rows.length === 1, 'search by roll number or name', { byRoll, byName: r.data?.rows?.length })
  await ClassSlot.create({ studentId: bilal._id, tutorId: tutor._id, dayOfWeek: 1, startTime: '20:00', endTime: '20:30', active: true })
  r = await http('GET', `/portal/lessons/plans?tutorId=${tutor._id}`, { user: admin })
  const withTutor = (await ClassSlot.distinct('studentId', { tutorId: tutor._id, active: true })).length
  ok(r.status === 200 && r.data.rows.length === withTutor && r.data.rows.some(x => x.rollNo === 'HID602') && r.data.rows.every(x => x.tutors.some(t => t.tutorId === 'T01')), 'filter by tutor', r.data?.rows?.map(x => x.rollNo))
  r = await http('GET', '/portal/lessons/plans', { user: tUser })
  ok(r.status === 403, 'a tutor cannot open the page', r.status)
  r = await http('GET', `/portal/lessons/plan/${amna._id}`, { user: admin })
  ok(r.status === 200 && r.data.current?.nazra?.surah === 3 && r.data.current.nazra.ayah === 9, "the office's form starts where the student is now, not at the first start", r.data?.current)
  r = await http('GET', `/portal/lessons/plan/${amna._id}`, { user: tUser })
  ok(r.status === 200 && r.data.current === null, 'a tutor gets no current place (they cannot change a setup)', r.data?.current)
  await LessonPlanRequest.create({ studentId: amna._id, subject: 'nazra', from: 8, to: 6, requestedBy: tUser._id })
  r = await http('DELETE', `/portal/lessons/plan/${amna._id}`, { user: qci })
  ok(r.status === 200 && r.data.plan.setup === false, 'QCI resets the setup')
  ok((await nextLesson(amna._id)).planned.length === 0 && !(await LessonPlanRequest.exists({ studentId: amna._id, status: 'pending' })), 'no planned lessons and waiting requests are cancelled')
  ok(await P.needsSetup(amna._id), 'the next class asks for the setup again')
  r = await http('PUT', `/portal/lessons/plan/${tahzeeb._id}`, { user: tUser, body: { none: true, subjects: {} } })
  ok(r.status === 200 && r.data.plan.setup === true, '"No reading lessons" is a valid setup (kalimas, duas only)')
} catch (err) {
  fail++
  console.error('CRASH', err)
} finally {
  server.close()
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
