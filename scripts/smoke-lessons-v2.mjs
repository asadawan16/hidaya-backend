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
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  if (mongoose.connection.name === SMOKE_DB) await mongoose.connection.dropDatabase().catch(e => console.error('drop failed:', e.message))
  await mongoose.disconnect()
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
