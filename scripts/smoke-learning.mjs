// Smoke test for Phase 2 C1 — the letter-joining game.
//
// Covers:
//   • words as units: harakat, IndoPak jazm / madd spellings, unsupported marks,
//     compose round trip, scoring letter vs harakat mistakes
//   • the Qaida word bank is copied in once; admins add / switch off / delete words;
//     tutors can't edit the bank
//   • test links: tutors only for their own students, too few words, the public
//     page (no hints), start / resume, scoring on the server, a double finish,
//     attempts used up, expiry, revoke, a time limit run out with the tab closed
//   • results on the student record, student practice saved (staff practice not),
//     the student's own list
//
// Runs against a THROWAWAY database (dbName hidaya_learning_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-learning.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import ClassSlot from '../models/ClassSlot.js'
import LearningWord from '../models/LearningWord.js'
import LearningTest from '../models/LearningTest.js'
import LearningAttempt from '../models/LearningAttempt.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { LEARNING_WORDS_SEED } from '../config/learningWordsSeed.js'
import { wordUnits, composeUnits, scoreAnswer } from '../utils/learningWords.js'
import { resetLearningSeedFlag } from '../controllers/portalLearningController.js'
import portalLearningRoutes from '../routes/portalLearningRoutes.js'
import publicLearningRoutes from '../routes/publicLearningRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_learning_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
resetLearningSeedFlag()

const app = express()
app.use(express.json())
app.use('/api/portal/learning', portalLearningRoutes)
app.use('/api/learning', publicLearningRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`
const tokenFor = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function call(user, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch { /* empty body */ }
  return { status: res.status, data }
}
const cp = (...n) => String.fromCodePoint(...n)
const answerOf = (w) => ({ wordId: w._id, units: w.units, timeMs: 1500 })

try {
  console.log('\nWords as letters and harakat')
  // اَبَدًا = alif+zabar, ba+zabar, dal+do zabar, alif
  const abadan = cp(0x0627, 0x064E, 0x0628, 0x064E, 0x062F, 0x064B, 0x0627)
  const u = wordUnits(abadan)
  ok(u?.length === 4 && u[0].m[0] === 'fatha' && u[2].m[0] === 'fathatan' && u[3].m.length === 0, 'اَبَدًا → 4 letters with their harakat', JSON.stringify(u))
  ok(composeUnits(u) === abadan, 'units write back to the same word')
  const kazzaba = wordUnits(cp(0x0643, 0x064E, 0x0630, 0x064E, 0x0651, 0x0628, 0x064E)) // zabar typed before tashdeed
  ok(kazzaba?.[1].m.join() === 'shadda,fatha', 'tashdeed is put before the vowel whatever the typing order', JSON.stringify(kazzaba?.[1]))
  ok(composeUnits(wordUnits(cp(0x0628, 0x064F, 0x0648, 0x06E1))) === composeUnits(wordUnits(cp(0x0628, 0x064F, 0x0648, 0x0652))), 'IndoPak jazm and the plain jazm are the same word')
  ok(wordUnits(cp(0x0628, 0x064E, 0x06E5)) === null, 'a mark the palette lacks (small waw) is not a game word')
  ok(wordUnits('ab') === null && wordUnits(cp(0x064E, 0x0628)) === null, 'Latin, or a mark before any letter, is refused')
  let s = scoreAnswer(u, u)
  ok(s.ok && s.letterErrors === 0 && s.harakatErrors === 0, 'the right answer scores ok')
  s = scoreAnswer(u, [u[0], { l: u[1].l, m: ['kasra'] }, u[2], u[3]])
  ok(!s.ok && s.letterErrors === 0 && s.harakatErrors === 1, 'a wrong zabar is a harakat mistake', JSON.stringify(s))
  s = scoreAnswer(u, [u[0], { l: cp(0x062A), m: ['fatha'] }, u[2]])
  ok(!s.ok && s.letterErrors === 2 && s.harakatErrors === 0, 'a wrong letter + a missing letter are two letter mistakes', JSON.stringify(s))

  // People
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
  const s1 = await Student.create({ name: 'Amna Siddiqui', rollNo: 'HID-1', status: 'active', userId: stUser._id })
  stUser.linkedStudentId = s1._id; await stUser.save()
  const s2 = await Student.create({ name: 'Other Child', rollNo: 'HID-2', status: 'active' })
  await ClassSlot.create({ studentId: s1._id, tutorId: tA._id, dayOfWeek: 1, startTime: '20:00', endTime: '20:30', active: true })

  console.log('\nThe word bank')
  let r = await call(admin, 'GET', '/portal/learning/lessons')
  const seedCount = await LearningWord.countDocuments({ source: 'qaida' })
  ok(r.status === 200 && seedCount === LEARNING_WORDS_SEED.length && seedCount > 500, `the Qaida words are copied in (${seedCount})`, `${r.status} ${seedCount}`)
  ok(r.data.some(l => l.lesson === 2 && /Joined/.test(l.title)), 'lessons come with their Qaida titles')
  resetLearningSeedFlag()
  await call(admin, 'GET', '/portal/learning/lessons')
  ok(await LearningWord.countDocuments({ source: 'qaida' }) === seedCount, 'reading again copies nothing twice')
  r = await call(uA, 'GET', '/portal/learning/words?lesson=2&limit=5')
  ok(r.status === 200 && r.data.records.length === 5 && r.data.total === 65, 'a tutor browses lesson 2 (65 words)', JSON.stringify(r.data?.total))
  r = await call(uA, 'POST', '/portal/learning/words', { arabic: abadan })
  ok(r.status === 403, "tutors can't change the word bank", String(r.status))
  const newWord = cp(0x0633, 0x064E, 0x0644, 0x064E, 0x0627, 0x0645, 0x064C) // سَلَامٌ
  r = await call(admin, 'POST', '/portal/learning/words', { arabic: newWord, qaidaLesson: 8, hint: 'Peace' })
  ok(r.status === 201 && r.data.units.length === 4 && r.data.hint === 'Peace', 'admin adds a word', JSON.stringify(r.data).slice(0, 160))
  const addedId = r.data?._id
  r = await call(admin, 'POST', '/portal/learning/words', { arabic: newWord })
  ok(r.status === 409, 'the same word twice is refused', String(r.status))
  r = await call(admin, 'POST', '/portal/learning/words', { arabic: cp(0x0628, 0x064E, 0x06E5) })
  ok(r.status === 422 && r.data.code === 'unsupported', 'a mark the game cannot build is refused in plain words', JSON.stringify(r.data))
  r = await call(admin, 'POST', '/portal/learning/words', { arabic: cp(0x0628, 0x064E) })
  ok(r.status === 422 && r.data.code === 'too_short', 'one letter is not a joining word')
  const qWord = await LearningWord.findOne({ source: 'qaida', qaidaLesson: 2 }).lean()
  r = await call(admin, 'DELETE', `/portal/learning/words/${qWord._id}`)
  ok(r.status === 200 && r.data.switchedOff && (await LearningWord.findById(qWord._id).lean()).active === false, 'a Qaida word is switched off, not deleted')
  r = await call(admin, 'PATCH', `/portal/learning/words/${qWord._id}`, { active: true })
  ok(r.status === 200 && r.data.active === true, 'and switched back on')
  r = await call(admin, 'DELETE', `/portal/learning/words/${addedId}`)
  ok(r.status === 200 && r.data.deleted && !(await LearningWord.exists({ _id: addedId })), 'an added word is deleted')

  console.log('\nTest links')
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s2._id, lessons: [2], count: 5 })
  ok(r.status === 403, "a tutor can't send a test to someone else's student", String(r.status))
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [29], count: 5 })
  ok(r.status === 422 && r.data.code === 'too_few', 'a lesson with no words is refused', JSON.stringify(r.data))
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [2, 6], count: 5, attemptsAllowed: 1, expiresInDays: 3 })
  ok(r.status === 201 && r.data.words === 5 && r.data.state === 'open' && /^[A-Za-z0-9_-]{16}$/.test(r.data.token), 'a tutor sends their student a 5-word test', JSON.stringify(r.data).slice(0, 200))
  const test = r.data
  const tok = test.token
  r = await call(uA, 'GET', '/portal/learning/tests')
  ok(r.status === 200 && r.data.records.length === 1 && r.data.records[0].student.name === 'Amna Siddiqui', 'the tutor sees it in their list')

  r = await call(null, 'GET', `/learning/t/${tok}`)
  ok(r.status === 200 && r.data.studentName === 'Amna' && r.data.words === 5 && r.data.attemptsLeft === 1 && r.data.state === 'open', 'the public page greets the child by first name', JSON.stringify(r.data))
  ok(!JSON.stringify(r.data).includes('units'), 'no words before Start')
  r = await call(null, 'GET', '/learning/t/not-a-real-token-123')
  ok(r.status === 404, 'a wrong link is not found')
  r = await call(null, 'POST', `/learning/t/${tok}/start`)
  ok(r.status === 200 && r.data.words.length === 5 && r.data.words.every(w => w.units && w.hint === undefined), 'Start gives the five words, no hints', JSON.stringify(r.data?.words?.[0]))
  const attemptId = r.data.attemptId
  const words = r.data.words
  r = await call(null, 'POST', `/learning/t/${tok}/start`)
  ok(r.status === 200 && String(r.data.attemptId) === String(attemptId), 'reopening the page resumes the same try')
  ok((await LearningTest.findById(test._id).lean()).attemptsUsed === 1, 'still only one try used')

  const answers = [
    answerOf(words[0]),
    answerOf(words[1]),
    { wordId: words[2]._id, units: words[2].units.map((x, i) => (i === 0 ? { ...x, m: x.m.length ? [] : ['fatha'] } : x)) },
    { wordId: words[3]._id, units: [{ l: 'x', m: [] }] }, // junk: unbuildable
  ] // words[4] left blank
  r = await call(null, 'POST', `/learning/t/${tok}/finish`, { attemptId, answers })
  ok(r.status === 200 && r.data.correct === 2 && r.data.total === 5 && r.data.score === 40, 'scored on the server: 2 of 5 = 40%', JSON.stringify({ c: r.data?.correct, t: r.data?.total, s: r.data?.score }))
  ok(r.data.perWord[2].harakatErrors === 1 && r.data.perWord[2].letterErrors === 0, 'a harakat mistake is told apart from a letter mistake')
  ok(r.data.perWord[3].answer === '' && r.data.perWord[4].letterErrors === words[4].units.length, 'junk and blank answers score as all letters missing')
  r = await call(null, 'POST', `/learning/t/${tok}/finish`, { attemptId, answers: words.map(answerOf) })
  ok(r.status === 200 && r.data.score === 40, 'a second Finish changes nothing')
  r = await call(null, 'GET', `/learning/t/${tok}`)
  ok(r.data.state === 'used' && r.data.attemptsLeft === 0 && r.data.bestScore === 40, 'the link now says it is used, with the best score')
  r = await call(null, 'POST', `/learning/t/${tok}/start`)
  ok(r.status === 409 && r.data.code === 'used', 'no more tries', JSON.stringify(r.data))

  // Expiry and revoke
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [2], count: 3, attemptsAllowed: 2 })
  const t2 = r.data
  await LearningTest.updateOne({ _id: t2._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
  r = await call(null, 'GET', `/learning/t/${t2.token}`)
  ok(r.data.state === 'expired', 'an old link says expired')
  r = await call(null, 'POST', `/learning/t/${t2.token}/start`)
  ok(r.status === 410 && r.data.code === 'expired', 'and cannot be started')
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [2], count: 3 })
  const t3 = r.data
  r = await call(uA, 'POST', `/portal/learning/tests/${t3._id}/revoke`)
  ok(r.status === 200 && r.data.state === 'revoked', 'the tutor closes a link')
  r = await call(null, 'POST', `/learning/t/${t3.token}/start`)
  ok(r.status === 410 && r.data.code === 'revoked', 'a closed link cannot be started')

  // Time limit run out with the tab closed.
  r = await call(uA, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [6], count: 3, timeLimitSec: 60, attemptsAllowed: 2 })
  const t4 = r.data
  r = await call(null, 'POST', `/learning/t/${t4.token}/start`)
  const a4 = r.data.attemptId
  await LearningAttempt.updateOne({ _id: a4 }, { $set: { startedAt: new Date(Date.now() - 5 * 60_000) } })
  r = await call(null, 'POST', `/learning/t/${t4.token}/start`)
  ok(r.status === 200 && String(r.data.attemptId) !== String(a4), 'after the time ran out, Start begins the second try')
  const old = await LearningAttempt.findById(a4).lean()
  ok(old.status === 'finished' && old.score === 0 && old.timeMs === 60_000, 'the first try is handed in with nothing answered')
  const a5 = r.data.attemptId
  await LearningAttempt.updateOne({ _id: a5 }, { $set: { startedAt: new Date(Date.now() - 2 * 60_000) } })
  r = await call(null, 'POST', `/learning/t/${t4.token}/finish`, { attemptId: a5, answers: r.data.words.map(answerOf) })
  ok(r.status === 200 && r.data.score === 100 && r.data.late === true, 'a late hand-in is kept and flagged late', JSON.stringify({ s: r.data?.score, late: r.data?.late }))

  console.log('\nResults and practice')
  r = await call(uA, 'GET', `/portal/learning/students/${s1._id}/results`)
  ok(r.status === 200 && r.data.summary.tests === 3 && r.data.tests.length === 4 && r.data.summary.best === 100, 'the student record lists tests and results', JSON.stringify(r.data?.summary))
  r = await call(uA, 'GET', `/portal/learning/students/${s2._id}/results`)
  ok(r.status === 403, "not another tutor's student")
  r = await call(stUser, 'GET', `/portal/learning/students/${s1._id}/results`)
  ok(r.status === 403, 'student accounts use their own list instead')

  r = await call(stUser, 'GET', '/portal/learning/practice?lessons=8&count=4')
  ok(r.status === 200 && r.data.words.length === 4 && r.data.words.every(w => w.qaidaLesson === 8) && r.data.lessons.length > 5, 'a student gets a practice round from lesson 8')
  const pw = r.data.words
  r = await call(stUser, 'POST', '/portal/learning/practice', { mode: 'timed', timeMs: 40_000, answers: [...pw.slice(0, 3).map(answerOf), { wordId: pw[3]._id, units: [] }] })
  ok(r.status === 200 && r.data.saved && r.data.score === 75, "the student's timed round is saved (75%)", JSON.stringify({ s: r.data?.score, saved: r.data?.saved }))
  r = await call(admin, 'POST', '/portal/learning/practice', { answers: pw.map(answerOf) })
  ok(r.status === 200 && r.data.saved === false && r.data.score === 100, "staff can play, but nothing is saved")
  r = await call(stUser, 'GET', '/portal/learning/mine')
  ok(r.status === 200 && r.data.attempts.some(a => a.mode === 'timed' && a.score === 75), 'the student sees their own rounds')
  ok(r.data.tests.length === 0, 'and no open tests (all used, expired or closed)')
  r = await call(stUser, 'GET', '/portal/learning/tests')
  ok(r.status === 403, 'students cannot list test links')

  console.log('\nNo lesson picked = every lesson')
  r = await call(stUser, 'GET', '/portal/learning/practice?count=6')
  ok(r.status === 200 && r.data.words.length === 6 && new Set(r.data.words.map(w => w.qaidaLesson)).size > 1, 'no lesson picked = words from every lesson (not lesson 1)')
  r = await call(stUser, 'GET', '/portal/learning/practice?lessons=&count=4')
  ok(r.status === 200 && r.data.words.length === 4, 'an empty lessons= is all lessons too')
  r = await call(admin, 'POST', '/portal/learning/tests', { studentId: s1._id, lessons: [], count: 4 })
  ok(r.status === 201 && r.data.words === 4, 'a test with no lesson picked draws from every lesson', JSON.stringify(r.data).slice(0, 160))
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
