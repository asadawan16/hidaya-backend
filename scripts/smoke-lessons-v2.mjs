// Smoke test for Phase 2 lessons (PHASE-2-IMPLEMENTATION-PLAN.md, Stages 2–3).
//
// Stage 2 (this file so far):
//   - utils/quranIndex.js: 114 surahs, 6,236 ayahs, 77,429 words; spot word
//     counts; ranges across surahs; para boundaries; bad input → 0
//   - utils/qaidaIndex.js: lessons, lines, revision lines skip practice lessons
//   - LessonEntry v2 fields are additive: a classic row still needs its
//     curriculum item; a structured row (`ref`) stands alone; quality and
//     mistake kinds are checked; an old row reads back unchanged
//   - StudentLessonState (one per student), ReviseItem, LessonSettings defaults
//     (opening dua → Durood Ibrahim, pop-up rules, 16-line IndoPak, job off)
//   - CurriculumItem takes the `ahadith` track and content meta
//   - the new models are in the data export
//
// Runs against a THROWAWAY database (dbName hidaya_lessons_v2_smoke) and drops it.
// Needs MONGODB_URI only. Run: node scripts/smoke-lessons-v2.mjs
import 'dotenv/config'
import mongoose from 'mongoose'
import LessonEntry from '../models/LessonEntry.js'
import StudentLessonState from '../models/StudentLessonState.js'
import ReviseItem from '../models/ReviseItem.js'
import LessonSettings from '../models/LessonSettings.js'
import CurriculumItem from '../models/CurriculumItem.js'
import ClassSession from '../models/ClassSession.js'
import * as Q from '../utils/quranIndex.js'
import * as K from '../utils/qaidaIndex.js'
import { EXPORT_COLLECTIONS } from '../config/dataExport.js'
import { DEFAULT_ROLE_PERMISSIONS, ALL_PERMISSIONS } from '../config/permissions.js'
import express from 'express'
import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import portalLessonRoutes from '../routes/portalLessonRoutes.js'
import portalScheduleRoutes from '../routes/portalScheduleRoutes.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}
const valid = async (doc) => { try { await doc.validate(); return true } catch { return false } }

console.log('\nQuran index (no text, numbers only)')
ok(Q.SURAH_AYAHS.length === 114 && Q.TOTAL_AYAHS === 6236 && Q.TOTAL_WORDS === 77429, '114 surahs, 6,236 ayahs, 77,429 words', [Q.SURAH_AYAHS.length, Q.TOTAL_AYAHS, Q.TOTAL_WORDS])
ok(Q.wordsInAyah(1, 1) === 4, '1:1 has 4 words')
ok(Q.wordsInRange(1, 1, 1, 7) === 29, 'Al-Fatihah has 29 words')
ok(Q.wordsInAyah(2, 255) === 50, 'Ayat ul Kursi (2:255) has 50 words')
ok(Q.wordsInRange(1, 7, 2, 1) === Q.wordsInAyah(1, 7) + Q.wordsInAyah(2, 1), 'a range can cross into the next surah')
ok(Q.wordsInRange(2, 5, 2, 3) === 0 && Q.wordsInAyah(1, 8) === 0 && Q.wordsInAyah(115, 1) === 0, 'backwards ranges and ayahs that do not exist → 0')
ok(Q.juzOf(1, 1) === 1 && Q.juzOf(2, 141) === 1 && Q.juzOf(2, 142) === 2 && Q.juzOf(114, 6) === 30, 'para of an ayah (2:141 → 1, 2:142 → 2, 114:6 → 30)')
ok(JSON.stringify(Q.ayahAt(Q.ayahIndex(36, 1))) === '[36,1]', 'ayahIndex / ayahAt round trip')
ok(Q.SURAH_NAMES[35][1] === 'Ya-Sin' || /ya/i.test(Q.SURAH_NAMES[35][1]), 'surah names are there', Q.SURAH_NAMES[35])

console.log('\nQaida index')
ok(K.QAIDA_LESSONS.length >= 17 && K.qaidaLesson(1)?.slug === 'huroof-mufradat', 'lessons in order, lesson 1 = the letters', K.QAIDA_LESSONS.length)
ok(K.qaidaCells(1, 1, 1, 99) === 29, 'lesson 1, page 1, every line → the 29 letters')
ok(K.qaidaCells(1, 1, 2, 2) > 0 && K.qaidaCells(1, 9, 1) === 0, 'one line has cells; a page that does not exist → 0')
const rev = K.revisionLines()
const practice = new Set(K.QAIDA_LESSONS.filter(l => l.exercise).map(l => l.n))
ok(rev.length > 50 && practice.size >= 2 && rev.every(r => !practice.has(r.lesson)), 'revision lines never come from practice (mashq) lessons', [rev.length, [...practice]])

console.log('\nPermissions and data export')
ok(ALL_PERMISSIONS.includes('lesson.settings'), 'lesson.settings exists')
ok(['super_admin', 'admin', 'principal'].every(r => DEFAULT_ROLE_PERMISSIONS[r].includes('lesson.settings')), 'super admin, admin and principal hold it by default')
ok(!DEFAULT_ROLE_PERMISSIONS.tutor.includes('lesson.settings') && !DEFAULT_ROLE_PERMISSIONS.student.includes('lesson.settings'), 'tutors and students do not')
const exported = new Set(EXPORT_COLLECTIONS.map(c => c.model.modelName))
ok(['StudentLessonState', 'ReviseItem', 'LessonSettings'].every(m => exported.has(m)), 'the three new models are backed up')

const SMOKE_DB = 'hidaya_lessons_v2_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([StudentLessonState.init(), LessonSettings.init()])

try {
  const ids = { studentId: new mongoose.Types.ObjectId(), tutorId: new mongoose.Types.ObjectId() }

  console.log('\nLessonEntry stays compatible')
  const classic = await LessonEntry.create({ ...ids, date: new Date(), items: [{ curriculumItemId: new mongoose.Types.ObjectId(), ayah: 'Al-Baqarah 1-5' }], customText: 'Quran: Para 1, Page 2, Line 5' })
  const back = await LessonEntry.findById(classic._id).lean()
  ok(back.items[0].ayah === 'Al-Baqarah 1-5' && back.customText.startsWith('Quran') && back.schemaVersion === undefined && back.items[0].ref === undefined && back.items[0].mistakes === undefined, 'an old-style row saves and reads back with no new fields added', back.items[0])
  ok(!(await valid(new LessonEntry({ ...ids, date: new Date(), items: [{ ayah: 'x' }] }))), 'a classic item still needs its curriculum item')
  const v2 = new LessonEntry({
    ...ids, date: new Date(), schemaVersion: 2, wordsRead: 50, quality: 'good',
    opening: { dua: true, durood: true }, checklist: [{ key: 'wudu', label: 'Wudu', done: true }],
    popups: [{ key: 'kalima', contentKey: 'kalima-tayyab', result: 'good' }],
    items: [{ ref: { kind: 'quran', surah: 2, ayahFrom: 255, ayahTo: 255, juz: 3 }, words: 50, quality: 'excellent', mistakes: [{ verseKey: '2:255', position: 3, unitIndex: 1, mark: 'لَ', kind: 'harakat' }] }],
  })
  ok(await valid(v2), 'a structured row (ref, quality, mistakes, opening, checklist, pop-ups) is valid without a curriculum item')
  await v2.save()
  ok((await LessonEntry.findById(v2._id).lean()).items[0].mistakes[0].kind === 'harakat', 'and saves')
  ok(!(await valid(new LessonEntry({ ...ids, date: new Date(), items: [{ ref: { kind: 'quran', surah: 2 }, quality: 'amazing' }] }))), 'an unknown quality is refused')
  ok(!(await valid(new LessonEntry({ ...ids, date: new Date(), items: [{ ref: { kind: 'quran', surah: 2 }, mistakes: [{ kind: 'spelling' }] }] }))), 'an unknown mistake kind is refused')
  ok(!(await valid(new LessonEntry({ ...ids, date: new Date(), items: [{ ref: { kind: 'quran', surah: 115 } }] }))), 'surah 115 is refused')

  console.log('\nStudent state, revise items, settings')
  await StudentLessonState.create({ studentId: ids.studentId, quran: { surah: 2, ayah: 255 }, checklist: [{ key: 'wudu', label: 'Wudu' }] })
  let dup = false
  try { await StudentLessonState.create({ studentId: ids.studentId }) } catch (e) { dup = e.code === 11000 }
  ok(dup, 'one lesson state per student')
  const ri = await ReviseItem.create({ studentId: ids.studentId, source: 'mistake', ref: { kind: 'quran', surah: 2, ayahFrom: 255, ayahTo: 255 }, marks: [{ verseKey: '2:255', position: 3, kind: 'harakat' }], lessonEntryId: v2._id })
  ok(ri.status === 'open' && ri.practised === 0, 'a revise item opens as open')
  const s = await LessonSettings.getSettings()
  const again = await LessonSettings.getSettings()
  ok(String(s._id) === String(again._id), 'lesson settings are one document')
  ok(s.openingSequence.map(o => o.ref).join() === 'kalimas:opening-dua,namaz:durood-ibrahim', 'the class opens with the opening dua, then Durood Ibrahim', s.openingSequence)
  const rule = (k) => s.popups.find(p => p.key === k)
  ok(rule('kalima').every === 2 && rule('ayat_ul_kursi').every === 10 && rule('qaida_lines').who === 'revision', 'pop-ups: kalima every 2nd class, Ayat ul Kursi every 10th, Qaida lines for revision students')
  ok(s.mushaf.script === 'indopak' && s.mushaf.linesPerPage === 16, 'IndoPak, 16 lines a page')
  ok(s.missed.autoMarkAfterMinutes === 180 && s.missed.streakThreshold === 3 && s.missed.jobEnabled === false, 'auto-missed: 3 h, 3 in a row, job off until the dry run')
  ok(s.ladder.join() === '1,2,4,7,14,30', 'Hifz ladder 1, 2, 4, 7, 14, 30 days')
  ok(!(await valid(new LessonSettings({ key: 'x', testDay: { holidays: ['1 Jan'] } }))), 'holidays must be YYYY-MM-DD')

  console.log('\nCurriculum and sessions')
  ok(await valid(new CurriculumItem({ track: 'ahadith', type: 'section', label: 'Ahadith' })), 'the ahadith track exists')
  ok(await valid(new CurriculumItem({ track: 'kalima', type: 'kalima', label: 'Kalima 1', meta: { contentRef: 'kalimas:kalima-tayyab', wordCount: 7, arabic: 'لَا إِلٰهَ' } })), 'curriculum items take contentRef, wordCount and arabic')
  ok(await valid(new ClassSession({ ...ids, date: new Date(), scheduledStart: '20:00', scheduledEnd: '20:30', missedReason: 'student_absent', autoMissed: true, testDay: true, lessonChoice: 'quran' })), 'a session takes missedReason, autoMissed, testDay, lessonChoice')
  ok(!(await valid(new ClassSession({ ...ids, date: new Date(), scheduledStart: '20:00', scheduledEnd: '20:30', missedReason: 'rain' }))), 'an unknown missed reason is refused')

  // ── Stage 3: the class flow over HTTP ──────────────────────────────────────
  const app = express()
  app.use(express.json())
  app.use('/api/portal/lessons', portalLessonRoutes)
  app.use('/api/portal/schedule', portalScheduleRoutes)
  const server = app.listen(0)
  const base = `http://127.0.0.1:${server.address().port}/api/portal`
  const tokenFor = (u) => jwt.sign({ id: u._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
  const call = async (u, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(u)}` }, body: body ? JSON.stringify(body) : undefined })
    let data = null; try { data = await r.json() } catch { /* empty */ }
    return { status: r.status, data }
  }
  try {
    const roles = {}
    for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
    const mk = (n, role, extra = {}) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], ...extra })
    const admin = await mk('admin', 'admin')
    const tUser = await mk('tutor', 'tutor')
    const tutor = await TutorProfile.create({ tutorId: 'T-1', userId: tUser._id, name: 'Tutor One' })
    await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })
    const student = await Student.create({ name: 'Ayesha', rollNo: 'HID-L1', status: 'active' })
    const sUser = await mk('student', 'student', { linkedStudentId: student._id })
    const other = await Student.create({ name: 'Other', rollNo: 'HID-L2', status: 'active' })
    const kalima = await CurriculumItem.create({ track: 'kalima', type: 'kalima', label: 'Kalima 1 — Tayyab', meta: { contentRef: 'kalimas:kalima-tayyab', wordCount: 7 } })

    const day = (n) => { const d = new Date(`${currentShiftDate()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d }
    let dayBack = 40
    const newSession = (st = student) => ClassSession.create({ studentId: st._id, tutorId: tutor._id, date: day(dayBack--), scheduledStart: '20:00', scheduledEnd: '20:30', status: 'scheduled' })
    const quran = (surah, ayahFrom, ayahTo, extra = {}) => ({ ref: { kind: 'quran', surah, ayahFrom, ayahTo }, ...extra })

    console.log('\nA1 Saving a picked lesson')
    const s1 = await newSession()
    let r = await call(tUser, 'POST', `/schedule/sessions/${s1._id}/complete`, { attendance: 'on_time', lessonChoice: 'quran', lesson: { items: [quran(2, 1, 5, { quality: 'good' })] } })
    ok(r.status === 200, 'tutor completes a class with a Quran range', r.data)
    let e1 = await LessonEntry.findOne({ sessionId: s1._id }).lean()
    ok(e1.schemaVersion === 2 && e1.items[0].words === Q.wordsInRange(2, 1, 2, 5) && e1.wordsRead === e1.items[0].words, 'words counted on the server', [e1.items[0].words, e1.wordsRead])
    ok(e1.items[0].ayah === 'Al-Baqarah 1 to 5' && e1.items[0].ref.juz === 1 && e1.quality === 'good', 'the old display string is composed and the para filled in', e1.items[0].ayah)
    ok((await ClassSession.findById(s1._id).lean()).lessonChoice === 'quran', 'the session remembers the subject')
    let st = await StudentLessonState.findOne({ studentId: student._id }).lean()
    ok(st.quran.surah === 2 && st.quran.ayah === 5 && st.classCount === 1, 'continue-from moves to 2:5, class 1', st)
    r = await call(tUser, 'POST', `/schedule/sessions/${s1._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 1, 6, { quality: 'good' })] } })
    st = await StudentLessonState.findOne({ studentId: student._id }).lean()
    ok(r.status === 200 && st.classCount === 1 && st.quran.ayah === 6, 're-logging the same class corrects it without counting it twice')
    r = await call(tUser, 'POST', `/schedule/sessions/${(await newSession())._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 300, 301)] } })
    ok(r.status === 400 && /no ayah 2:300/.test(r.data?.error), 'an ayah that does not exist is refused', r.data)
    r = await call(tUser, 'POST', `/schedule/sessions/${(await newSession())._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 9, 3)] } })
    ok(r.status === 400, 'a backwards range is refused')
    const s2 = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${s2._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 3, 8, { quality: 'normal' }), { ref: { kind: 'item' }, curriculumItemId: String(kalima._id), quality: 'good' }, { ref: { kind: 'qaida', qaidaLesson: 1, qaidaPage: 1, lineFrom: 1, lineTo: 2 } }] } })
    const e2 = await LessonEntry.findOne({ sessionId: s2._id }).lean()
    ok(e2.items[0].repeat === true, 'reading 2:3–8 again after 2:1–6 → repeat')
    ok(e2.items[1].words === 7 && e2.items[2].words === K.qaidaCells(1, 1, 1, 2), 'a kalima counts its words; Qaida lines count their cells', [e2.items[1].words, e2.items[2].words])
    ok(e2.wordsRead === e2.items.reduce((n, i) => n + i.words, 0) && e2.quality === 'normal', "the day's words add up; the class's quality is its weakest part")
    st = await StudentLessonState.findOne({ studentId: student._id }).lean()
    ok(st.quran.ayah === 6 && st.qaida.lesson === 1 && st.qaida.line === 2, 'a repeat does not move continue-from; Qaida position is kept', st.quran)

    console.log('\nA2 Mistakes → revise items')
    const s3 = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${s3._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 7, 10, { quality: 'normal', mistakes: [{ verseKey: '2:8', position: 3, unitIndex: 1, mark: 'نَ', kind: 'harakat' }, { verseKey: 'bad', kind: 'nonsense' }] }), quran(2, 11, 12, { quality: 'not_good' })] } })
    const e3 = await LessonEntry.findOne({ sessionId: s3._id }).lean()
    ok(e3.items[0].mistakes.length === 2 && e3.items[0].mistakes[1].kind === 'letter' && !e3.items[0].mistakes[1].verseKey && String(e3.items[0].mistakes[0].by) === String(tUser._id), 'marks are cleaned (bad key dropped, unknown kind → letter) and signed by the tutor', e3.items[0].mistakes)
    let open = await ReviseItem.find({ studentId: student._id, status: 'open' }).lean()
    ok(open.length === 2 && open.some(x => x.source === 'mistake' && x.marks.length === 2) && open.some(x => x.source === 'weak_rating'), 'one revise item for the marked portion, one for the "Not good" one', open.map(o => o.source))
    await call(tUser, 'POST', `/schedule/sessions/${s3._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 7, 10, { quality: 'normal', mistakes: [{ verseKey: '2:8', position: 3, kind: 'madd' }] }), quran(2, 11, 12, { quality: 'not_good' })] } })
    ok((await ReviseItem.countDocuments({ studentId: student._id, status: 'open' })) === 2, 're-logging replaces the revise items, never piles them up')
    const s4 = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${s4._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 8, 8, { quality: 'excellent' })] } })
    open = await ReviseItem.find({ studentId: student._id, status: 'open' }).lean()
    ok(open.length === 1 && open[0].source === 'weak_rating', 'reading the marked ayah well again clears its revise item')

    console.log('\nA3/A4 What the next class opens with')
    r = await call(tUser, 'GET', `/lessons/next/${student._id}`)
    ok(r.status === 200 && r.data.continueFrom.quran.next.surah === 2 && r.data.continueFrom.quran.next.ayah === 13, 'continue from 2:13 (after 2:11–12, the last new portion; repeats do not move it)', r.data?.continueFrom)
    ok(r.data.opening.map(o => o.contentKey).join() === 'kalimas:opening-dua,namaz:durood-ibrahim', 'opens with the opening dua, then Durood Ibrahim')
    ok(r.data.revise.length === 1 && r.data.revise[0].label === 'Al-Baqarah 11 to 12', 'open revise items are offered', r.data.revise)
    r = await call(sUser, 'GET', `/lessons/next/${student._id}`)
    ok(r.status === 403, 'a student account cannot open the runner data')

    // Twelve classes from a fresh student: which pop-ups come when.
    const fresh = await Student.create({ name: 'Fresh', rollNo: 'HID-L3', status: 'active' })
    const seen = []
    for (let i = 1; i <= 12; i++) {
      const nx = (await call(tUser, 'GET', `/lessons/next/${fresh._id}`)).data
      seen.push({ n: nx.classNumber, keys: nx.popups.map(p => p.key), kalima: nx.popups.find(p => p.key === 'kalima')?.contentKey })
      const ses = await newSession(fresh)
      await call(tUser, 'POST', `/schedule/sessions/${ses._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(1, 1, 7, { quality: 'good' })], popups: nx.popups.map(p => ({ key: p.key, contentKey: (p.contentKey || '').split(':')[1] || '', result: 'good' })) } })
    }
    ok(seen.map(x => x.n).join() === '1,2,3,4,5,6,7,8,9,10,11,12', 'class numbers count up 1…12')
    ok(seen.filter(x => x.keys.includes('kalima')).map(x => x.n).join() === '2,4,6,8,10,12', 'a kalima every 2nd class', seen.map(x => x.keys))
    ok(seen.filter(x => x.keys.includes('ayat_ul_kursi')).map(x => x.n).join() === '10', 'Ayat ul Kursi at class 10')
    ok(!seen.some(x => x.keys.includes('qaida_lines')), 'no Qaida revision lines for a student not in revision mode')
    const kalimas = seen.filter(x => x.kalima).map(x => x.kalima)
    ok(new Set(kalimas).size === 6 && kalimas[0] === 'kalimas:kalima-tayyab', 'the kalimas take turns (all six in 12 classes)', kalimas)

    r = await call(tUser, 'PUT', `/lessons/state/${fresh._id}`, { revisionMode: true })
    ok(r.status === 200 && r.data.revisionMode === true, 'the tutor switches revision mode on')
    const a = (await call(tUser, 'GET', `/lessons/next/${fresh._id}`)).data
    const b = (await call(tUser, 'GET', `/lessons/next/${fresh._id}`)).data
    const lines = a.popups.find(p => p.key === 'qaida_lines')?.lines || []
    ok(lines.length === 3 && JSON.stringify(lines) === JSON.stringify(b.popups.find(p => p.key === 'qaida_lines').lines), '3 Qaida lines, the same ones each time the runner opens', lines)
    const practice = new Set(K.QAIDA_LESSONS.filter(l => l.exercise).map(l => l.n))
    ok(lines.every(l => !practice.has(l.lesson)), '…never from a practice lesson')

    console.log('\nChecklist, settings, the student\'s own view')
    r = await call(tUser, 'PUT', `/lessons/state/${student._id}`, { checklist: [{ label: 'Wudu' }] })
    ok(r.status === 403, 'a tutor cannot change the parents\' checklist')
    r = await call(admin, 'PUT', `/lessons/state/${student._id}`, { checklist: [{ label: 'Wudu' }, { label: 'Prayed Maghrib' }, { label: '' }] })
    ok(r.status === 200 && r.data.checklist.map(c => c.key).join() === 'wudu,prayed_maghrib', 'the office sets it (empty rows dropped)', r.data)
    ok((await call(tUser, 'GET', `/lessons/next/${student._id}`)).data.checklist.length === 2, 'the runner gets it')
    ok((await call(tUser, 'GET', '/lessons/settings')).status === 200, 'tutors can read lesson settings')
    ok((await call(tUser, 'PUT', '/lessons/settings', { popups: [{ key: 'kalima', every: 3 }] })).status === 403, 'tutors cannot change them')
    r = await call(admin, 'PUT', '/lessons/settings', { popups: [{ key: 'kalima', every: 3 }, { key: 'nope', every: 1 }], testDay: { holidays: ['2026-12-25', 'bad', '2026-12-25'] } })
    ok(r.status === 200 && r.data.popups.find(p => p.key === 'kalima').every === 3 && r.data.testDay.holidays.join() === '2026-12-25', 'admin changes a rule and adds a holiday (junk ignored)', r.data?.testDay)

    // A class that began 10 minutes ago (PKT): a class that hasn't started yet can't be completed.
    const began = new Date(Date.now() + 5 * 3600_000 - 10 * 60_000)
    const at = { date: new Date(`${began.toISOString().slice(0, 10)}T00:00:00Z`), scheduledStart: began.toISOString().slice(11, 16), scheduledEnd: new Date(began.getTime() + 30 * 60_000).toISOString().slice(11, 16) }
    const today = await ClassSession.create({ studentId: student._id, tutorId: tutor._id, ...at, status: 'started' })
    await ClassSession.create({ studentId: other._id, tutorId: tutor._id, ...at, status: 'started' })
    await call(tUser, 'POST', `/schedule/sessions/${today._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 13, 14, { quality: 'good', mistakes: [{ verseKey: '2:13', position: 2, kind: 'letter' }] })] } })
    r = await call(sUser, 'GET', '/lessons/today')
    ok(r.status === 200 && r.data.classes.length === 1 && r.data.classes[0].lesson.items[0].mistakes.length === 1, 'the student sees today\'s class and its marks — only their own', r.data?.classes?.length)
    ok((await call(admin, 'GET', '/lessons/today')).status === 403, '/today is for student accounts')

    r = await call(tUser, 'GET', `/schedule/sessions/${s1._id}`)
    ok(r.status === 200 && r.data.studentId?.name === 'Ayesha', 'GET one session: its own tutor can load it (the lesson page)')
    const otherTutor = await mk('tutor2', 'tutor')
    r = await call(otherTutor, 'GET', `/schedule/sessions/${s1._id}`)
    ok(r.status === 404, 'another tutor cannot')
    r = await call(sUser, 'GET', `/schedule/sessions/${s1._id}`)
    ok(r.status === 200, "the class's own student account can")

    console.log('\nOlder readers keep working')
    r = await call(admin, 'GET', `/lessons/history/${student._id}?limit=50`)
    const row = r.data.records.find(x => String(x._id) === String(e1._id))
    ok(r.status === 200 && row && row.taught === 'Al-Baqarah 1 to 6' && row.items[0].ayah === 'Al-Baqarah 1 to 6' && row.quality === 'good', 'history: the summary reads "Al-Baqarah 1–6"', row?.taught)
    ok(['_id', 'date', 'kind', 'classStart', 'classEnd', 'taught', 'notes', 'tutorName', 'track', 'items', 'customText'].every(k => k in row), 'history keeps every field the mobile app reads')
    const legacy = await LessonEntry.create({ studentId: student._id, tutorId: tutor._id, date: day(50), items: [{ curriculumItemId: kalima._id, ayah: 'Al-Fatiha 1-7', fromPage: 1 }] })
    r = await call(admin, 'GET', `/lessons/history/${student._id}?limit=50`)
    const old = r.data.records.find(x => String(x._id) === String(legacy._id))
    ok(old.taught === 'Kalima 1 — Tayyab p1, ayah Al-Fatiha 1-7' && old.items[0].ref === null && old.items[0].words === null, 'an old row summarises exactly as before, new fields null', old.taught)
    const s9 = await newSession()
    await ClassSession.updateOne({ _id: s9._id }, { $set: { status: 'completed', needsLessonLog: true } })
    r = await call(tUser, 'POST', '/lessons', { sessionId: String(s9._id), studentId: String(student._id), tutorId: String(tutor._id), date: s9.date, items: [quran(2, 15, 16, { quality: 'good' })] })
    const s9b = await ClassSession.findById(s9._id).lean()
    ok(r.status === 201 && String(s9b.lessonEntryId) === String(r.data._id) && s9b.needsLessonLog === false, 'logging from the Lessons page links the class and clears "log your lesson"')

    // ── Fixes (5 Dec 2026 audit) ───────────────────────────────────────────
    console.log('\nA saved class opens on its lesson')
    r = await call(tUser, 'GET', `/schedule/sessions/${s1._id}`)
    ok(r.data.lesson?._id === String(e1._id) && r.data.lesson.items[0].ref.ayahTo === 6, 'GET one session carries the lesson already saved', r.data.lesson?._id)
    const s10 = await newSession()
    ok((await call(tUser, 'GET', `/schedule/sessions/${s10._id}`)).data.lesson === null, '…and null for a class with none')

    console.log('\n"Did not come" with nothing read')
    r = await call(tUser, 'POST', `/schedule/sessions/${s10._id}/complete`, { attendance: 'no_show', attendanceTouched: true, lesson: { items: [] } })
    const s10b = await ClassSession.findById(s10._id).lean()
    ok(r.status === 200 && s10b.status === 'missed' && s10b.missedReason === 'student_absent' && s10b.attendance === 'no_show' && !s10b.needsLessonLog, 'is marked missed (student absent), never completed', [s10b.status, s10b.missedReason, s10b.needsLessonLog])
    ok(!(await LessonEntry.exists({ sessionId: s10._id })), '…and no lesson is made')

    console.log('\nContinue-from never moves backwards or sideways')
    const before = (await StudentLessonState.findOne({ studentId: student._id }).lean()).quran
    const old1 = await ClassSession.create({ studentId: student._id, tutorId: tutor._id, date: day(60), scheduledStart: '20:00', scheduledEnd: '20:30', status: 'scheduled' })
    await call(tUser, 'POST', `/schedule/sessions/${old1._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(3, 1, 4, { quality: 'good' })] } })
    let pos = (await StudentLessonState.findOne({ studentId: student._id }).lean()).quran
    ok(pos.surah === before.surah && pos.ayah === before.ayah, 'logging an older class late leaves it where it is', [pos.surah, pos.ayah])
    const sab = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${sab._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(4, 1, 3, { quality: 'good', portion: 'sabqi' }), quran(5, 1, 2, { quality: 'good', fromRevise: true })] } })
    pos = (await StudentLessonState.findOne({ studentId: student._id }).lean()).quran
    ok(pos.surah === before.surah && pos.ayah === before.ayah, 'a Hifz sabqi portion and a revise item added back do not move it', [pos.surah, pos.ayah])
    const eSab = await LessonEntry.findOne({ sessionId: sab._id }).lean()
    ok(eSab.items[0].portion === 'sabqi' && eSab.items[1].fromRevise === true, 'portion and "added from revise" are kept on the items')
    const revS = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${revS._id}/complete`, { attendance: 'on_time', lesson: { kind: 'revision', items: [quran(6, 1, 2, { quality: 'good' })] } })
    pos = (await StudentLessonState.findOne({ studentId: student._id }).lean()).quran
    ok(pos.surah === before.surah, 'nor does a revision lesson', pos.surah)
    const { quranForecast } = await import('../services/lessonSummary.js')
    const { riskInputs } = await import('../services/studentRisk.js')
    const fc = await quranForecast(student._id)
    ok(fc.position?.surah === before.surah, 'the forecast reads the same position', fc.position)

    console.log('\nMarks outside the range are dropped')
    const sm = await newSession()
    await call(tUser, 'POST', `/schedule/sessions/${sm._id}/complete`, { attendance: 'on_time', lesson: { items: [
      quran(2, 20, 21, { quality: 'normal', mistakes: [{ verseKey: '2:20', position: 1, kind: 'letter' }, { verseKey: '2:25', position: 1, kind: 'letter' }, { verseKey: '1:1', position: 1, kind: 'letter' }] }),
      { ref: { kind: 'qaida', qaidaLesson: 1, qaidaPage: 1, lineFrom: 1, lineTo: 2 }, mistakes: [{ qaidaLesson: 1, qaidaPage: 1, qaidaLine: 2, cell: 0 }, { qaidaLesson: 1, qaidaPage: 1, qaidaLine: 4, cell: 0 }, { qaidaLesson: 2, qaidaPage: 1, qaidaLine: 1, cell: 0 }] },
    ] } })
    const eM = await LessonEntry.findOne({ sessionId: sm._id }).lean()
    ok(eM.items[0].mistakes.length === 1 && eM.items[0].mistakes[0].verseKey === '2:20', 'Quran: a mark on 2:25 or 1:1 for 2:20–21 is dropped', eM.items[0].mistakes.map(m => m.verseKey))
    ok(eM.items[1].mistakes.length === 1 && eM.items[1].mistakes[0].qaidaLine === 2, 'Qaida: another line or lesson is dropped', eM.items[1].mistakes)

    console.log('\nRe-logging with the quick form clears the word-by-word fields')
    await call(tUser, 'POST', `/schedule/sessions/${sm._id}/complete`, { attendance: 'on_time', lesson: { items: [{ curriculumItemId: String(kalima._id), ayah: 'Kalima' }] } })
    const eQ = await LessonEntry.findOne({ sessionId: sm._id }).lean()
    ok(eQ.schemaVersion === undefined && eQ.wordsRead === undefined && eQ.quality === undefined && eQ.checklist === undefined && eQ.items.length === 1 && !eQ.items[0].ref, 'schemaVersion, words, quality and checklist are gone', [eQ.schemaVersion, eQ.wordsRead, eQ.quality])
    ok((await ReviseItem.countDocuments({ lessonEntryId: eM._id, status: 'open' })) === 0, '…and so are the revise items its marks had opened')

    console.log('\nRevising well is not "same portion again"')
    const riskStudent = await Student.create({ name: 'Risk', rollNo: 'HID-L4', status: 'active' })
    for (const items of [
      [quran(1, 1, 7, { quality: 'good' })],
      [quran(1, 1, 7, { quality: 'good' }), quran(2, 1, 2, { quality: 'good' })], // a repeat beside a new portion
      [quran(1, 1, 7, { quality: 'good', portion: 'sabqi' })],                   // Hifz sabqi
      [quran(1, 1, 7, { quality: 'good', fromRevise: true })],                   // added back from revise
      [quran(1, 1, 7, { quality: 'good' })],                                     // only a repeat
    ]) {
      const ses = await newSession(riskStudent)
      await call(tUser, 'POST', `/schedule/sessions/${ses._id}/complete`, { attendance: 'on_time', lesson: { items } })
    }
    const ri2 = await riskInputs(riskStudent._id)
    ok(ri2.lessons.map(l => l.repeat).join() === 'false,false,false,false,true', 'only the lesson that read nothing new counts as a repeat', ri2.lessons.map(l => l.repeat))

    console.log('\nChecklist keys in Urdu')
    r = await call(admin, 'PUT', `/lessons/state/${riskStudent._id}`, { checklist: [{ label: 'وضو' }, { label: 'نماز' }, { label: 'Wudu' }, { label: 'wudu!' }] })
    const keys = r.data.checklist.map(c => c.key)
    ok(r.status === 200 && new Set(keys).size === 4 && keys.every(k => k && k !== '_'), 'every label gets its own key', keys)

    console.log('\nReset removes the lesson and what came of it')
    // The newest class (today's, made later), so it is the one continue-from follows.
    const sr = await ClassSession.create({ studentId: student._id, tutorId: tutor._id, ...at, status: 'started' })
    await call(tUser, 'POST', `/schedule/sessions/${sr._id}/complete`, { attendance: 'on_time', lesson: { items: [quran(2, 30, 31, { quality: 'normal', mistakes: [{ verseKey: '2:30', position: 1, kind: 'letter' }] })] } })
    const eR = await LessonEntry.findOne({ sessionId: sr._id }).lean()
    const countBefore = (await StudentLessonState.findOne({ studentId: student._id }).lean()).classCount
    ok((await ReviseItem.countDocuments({ lessonEntryId: eR._id })) === 1 && (await StudentLessonState.findOne({ studentId: student._id }).lean()).quran.ayah === 31, 'a lesson with a mark: one revise item, continue-from at 2:31')
    const superUser = await mk('super', 'super_admin')
    r = await call(superUser, 'POST', `/schedule/sessions/${sr._id}/reset`)
    const stR = await StudentLessonState.findOne({ studentId: student._id }).lean()
    ok(r.status === 200 && !(await LessonEntry.exists({ _id: eR._id })) && (await ReviseItem.countDocuments({ lessonEntryId: eR._id })) === 0, 'the class resets: its lesson and its revise items go', r.status)
    ok(stR.classCount === countBefore - 1 && !(stR.quran.surah === 2 && stR.quran.ayah === 31), 'the class no longer counts and continue-from goes back', [stR.classCount, countBefore, stR.quran])

    console.log('\nA tutor logs only for their own students and classes')
    const t2Profile = await TutorProfile.create({ tutorId: 'T-2', userId: otherTutor._id, name: 'Tutor Two' })
    await User.updateOne({ _id: otherTutor._id }, { linkedTutorId: t2Profile._id })
    r = await call(otherTutor, 'POST', '/lessons', { studentId: String(student._id), tutorId: String(t2Profile._id), date: new Date(), items: [quran(2, 40, 41)] })
    ok(r.status === 403, 'another tutor cannot log a lesson for this student', r.status)
    r = await call(otherTutor, 'POST', '/lessons', { sessionId: String(s1._id), studentId: String(student._id), tutorId: String(t2Profile._id), date: new Date(), items: [quran(2, 40, 41)] })
    ok(r.status === 403, "…nor through someone else's class", r.status)
    r = await call(tUser, 'POST', '/lessons', { sessionId: String(s1._id), studentId: String(other._id), tutorId: String(tutor._id), date: new Date(), items: [quran(2, 40, 41)] })
    ok(r.status === 400, 'a class must belong to the student it is logged for', r.status)
    r = await call(admin, 'POST', '/lessons', { sessionId: String(new mongoose.Types.ObjectId()), studentId: String(student._id), tutorId: String(tutor._id), date: new Date(), items: [quran(2, 40, 41)] })
    ok(r.status === 404, 'a class that does not exist is refused', r.status)
    ok((await call(otherTutor, 'GET', `/lessons/revision/${student._id}`)).status === 404 && (await call(otherTutor, 'POST', `/lessons/revision/${student._id}`, { n: 36 })).status === 404, "another tutor cannot read or change this student's Hifz revision")
    const ClassSlot = (await import('../models/ClassSlot.js')).default
    await ClassSlot.collection.insertOne({ studentId: student._id, tutorId: t2Profile._id, dayOfWeek: 1, startTime: '20:00', durationMinutes: 30, active: true })
    ok((await call(otherTutor, 'GET', `/lessons/revision/${student._id}`)).status === 200, '…until they teach the student')
  } finally {
    server.close()
  }
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  if (mongoose.connection.name === SMOKE_DB) await mongoose.connection.dropDatabase().catch(e => console.error('drop failed:', e.message))
  await mongoose.disconnect()
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
