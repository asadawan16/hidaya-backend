import crypto from 'node:crypto'
import mongoose from 'mongoose'
import LearningWord from '../models/LearningWord.js'
import LearningTest from '../models/LearningTest.js'
import LearningAttempt from '../models/LearningAttempt.js'
import Student from '../models/Student.js'
import { isStudentAccount } from '../middleware/studentScope.js'
import { viewerStudentScope } from '../services/studentRisk.js'
import { logActivity } from '../utils/activityLogger.js'
import { wordUnits, composeUnits, cleanUnits, scoreAnswer } from '../utils/learningWords.js'
import { LEARNING_WORDS_SEED, QAIDA_LESSON_TITLES } from '../config/learningWordsSeed.js'

/**
 * Letter-joining game (Phase 2, C1). A word is shown; the student builds it
 * from letter tiles and harakat, and the letters join on screen. The browser
 * sends the units it built; scoring is always done here.
 *
 *   Staff  (/api/portal/learning)  word bank (learning.manage), test links and
 *          results (learning.assign — a tutor only for the students they teach)
 *   Student (/api/portal/learning/practice, /mine)  practice and timed rounds
 *          on their own account; staff may try them too (nothing is saved)
 *   Public (/api/learning/t/:token)  a test link, no login (like /my-class)
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v))
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const clampInt = (v, min, max, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt }
const fail = (res, err, what) => { console.error(`${what} error:`, err); res.status(500).json({ error: 'Server error' }) }

// ── The word bank ──────────────────────────────────────────────────────────

let seeded = false
/** Copy the Qaida words in once per database (they are switched off, never deleted). */
export async function ensureLearningWords() {
  if (seeded) return
  if (!(await LearningWord.exists({ source: 'qaida' }))) {
    const docs = []
    for (const [arabic, lesson] of LEARNING_WORDS_SEED) {
      const units = wordUnits(arabic)
      if (units) docs.push({ arabic: composeUnits(units), units, qaidaLesson: lesson, source: 'qaida' })
    }
    try { await LearningWord.insertMany(docs, { ordered: false }) } catch (err) { if (err?.code !== 11000 && !err?.writeErrors) throw err }
  }
  seeded = true
}
export function resetLearningSeedFlag() { seeded = false } // smoke tests drop the DB

const wordView = (w, { hint = true } = {}) => ({
  _id: w._id, arabic: w.arabic, units: w.units, qaidaLesson: w.qaidaLesson ?? null,
  ...(hint ? { hint: w.hint || '' } : {}),
})

// GET /lessons — the Qaida lessons with game words, and how many are on.
export async function getLessons(req, res) {
  try {
    await ensureLearningWords()
    const rows = await LearningWord.aggregate([
      { $group: { _id: '$qaidaLesson', total: { $sum: 1 }, active: { $sum: { $cond: ['$active', 1, 0] } } } },
      { $sort: { _id: 1 } },
    ])
    res.json(rows.map(r => ({ lesson: r._id ?? null, title: r._id ? (QAIDA_LESSON_TITLES[r._id] || `Lesson ${r._id}`) : 'Added words', total: r.total, active: r.active })))
  } catch (err) { fail(res, err, 'Learning lessons') }
}

// GET /words?lesson=&q=&status=all|on|off&page=&limit=
export async function listWords(req, res) {
  try {
    await ensureLearningWords()
    const filter = {}
    if (req.query.lesson === 'none') filter.qaidaLesson = null
    else if (req.query.lesson) filter.qaidaLesson = clampInt(req.query.lesson, 1, 30, 1)
    if (req.query.status === 'on') filter.active = true
    if (req.query.status === 'off') filter.active = false
    if (req.query.q) {
      const units = wordUnits(req.query.q)
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      filter.$or = [{ arabic: units ? composeUnits(units) : rx }, { hint: rx }, { arabic: rx }]
    }
    const page = clampInt(req.query.page, 1, 1000, 1)
    const limit = clampInt(req.query.limit, 1, 200, 60)
    const [total, records] = await Promise.all([
      LearningWord.countDocuments(filter),
      LearningWord.find(filter).sort({ qaidaLesson: 1, createdAt: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    ])
    res.json({ records: records.map(w => ({ ...wordView(w), active: w.active, source: w.source })), total, page, pages: Math.max(1, Math.ceil(total / limit)) })
  } catch (err) { fail(res, err, 'Learning words') }
}

// POST /words (learning.manage) { arabic, qaidaLesson?, hint? }
export async function createWord(req, res) {
  try {
    const units = wordUnits(req.body?.arabic)
    if (!units) return res.status(422).json({ error: 'Type one Arabic word using letters and zabar, zer, pesh, jazm, tashdeed, tanween, khari zabar, khari zer, ulta pesh or madd only.', code: 'unsupported' })
    if (units.length < 2) return res.status(422).json({ error: 'A word needs at least two letters to join.', code: 'too_short' })
    const arabic = composeUnits(units)
    if (await LearningWord.exists({ arabic })) return res.status(409).json({ error: 'This word is already in the word bank.', code: 'exists' })
    const qaidaLesson = req.body?.qaidaLesson ? clampInt(req.body.qaidaLesson, 1, 30, null) : null
    const w = await LearningWord.create({ arabic, units, qaidaLesson, hint: String(req.body?.hint || '').slice(0, 120), source: 'admin', createdBy: req.user._id })
    res.status(201).json({ ...wordView(w.toObject()), active: true, source: 'admin' })
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'This word is already in the word bank.', code: 'exists' })
    fail(res, err, 'Create learning word')
  }
}

// PATCH /words/:id (learning.manage) { active?, hint?, qaidaLesson? }
export async function updateWord(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Word not found' })
    const w = await LearningWord.findById(req.params.id)
    if (!w) return res.status(404).json({ error: 'Word not found' })
    const b = req.body || {}
    if (typeof b.active === 'boolean') w.active = b.active
    if (b.hint !== undefined) w.hint = String(b.hint || '').slice(0, 120)
    if (b.qaidaLesson !== undefined) w.qaidaLesson = b.qaidaLesson ? clampInt(b.qaidaLesson, 1, 30, null) : null
    await w.save()
    res.json({ ...wordView(w.toObject()), active: w.active, source: w.source })
  } catch (err) { fail(res, err, 'Update learning word') }
}

// DELETE /words/:id (learning.manage) — an added word is deleted; a Qaida word is switched off.
export async function deleteWord(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Word not found' })
    const w = await LearningWord.findById(req.params.id)
    if (!w) return res.status(404).json({ error: 'Word not found' })
    if (w.source === 'qaida') { w.active = false; await w.save(); return res.json({ ok: true, switchedOff: true }) }
    await w.deleteOne()
    res.json({ ok: true, deleted: true })
  } catch (err) { fail(res, err, 'Delete learning word') }
}

/** Active words from these lessons (all lessons when empty), in random order. */
async function pickWords({ lessons = [], count = 10 }) {
  await ensureLearningWords()
  const match = { active: true }
  if (lessons.length) match.qaidaLesson = { $in: lessons }
  return LearningWord.aggregate([{ $match: match }, { $sample: { size: count } }])
}
// '' or junk is no lesson at all (Number('') is 0, which clampInt would turn into lesson 1).
const lessonList = (v) => [...new Set(String(Array.isArray(v) ? v.join(',') : v || '').split(',')
  .map(x => x.trim()).filter(x => /^\d+$/.test(x)).map(x => clampInt(x, 1, 30, null)).filter(Boolean))].slice(0, 20)

// ── Scoring ────────────────────────────────────────────────────────────────

/** Score a round: `words` in order, `answers` [{ wordId, units, timeMs, hinted }]. */
export function scoreRound(words, answers = []) {
  const byWord = new Map((Array.isArray(answers) ? answers : []).map(a => [String(a?.wordId), a]))
  const perWord = words.map(w => {
    const a = byWord.get(String(w._id))
    const units = a ? cleanUnits(a.units) : null
    const s = scoreAnswer(w.units, units || [])
    return {
      wordId: w._id, arabic: w.arabic, answer: units ? composeUnits(units) : '',
      ok: s.ok, letterErrors: s.letterErrors, harakatErrors: s.harakatErrors,
      timeMs: clampInt(a?.timeMs, 0, 3_600_000, 0), hinted: Boolean(a?.hinted),
    }
  })
  const correct = perWord.filter(p => p.ok).length
  return {
    perWord,
    total: perWord.length,
    correct,
    score: perWord.length ? Math.round((correct / perWord.length) * 100) : 0,
    letterErrors: perWord.reduce((n, p) => n + p.letterErrors, 0),
    harakatErrors: perWord.reduce((n, p) => n + p.harakatErrors, 0),
  }
}

const attemptView = (a) => ({
  _id: a._id, mode: a.mode, testId: a.testId || null, score: a.score ?? null, correct: a.correct, total: a.total,
  letterErrors: a.letterErrors, harakatErrors: a.harakatErrors, timeMs: a.timeMs ?? null, late: Boolean(a.late),
  startedAt: a.startedAt, finishedAt: a.finishedAt || null, status: a.status, perWord: a.perWord || [],
})

// ── Student practice (portal) ─────────────────────────────────────────────

// GET /practice?lessons=2,6&count=10 — a round of words (anyone signed in).
export async function getPractice(req, res) {
  try {
    const words = await pickWords({ lessons: lessonList(req.query.lessons), count: clampInt(req.query.count, 3, 30, 10) })
    res.json({ words: words.map(w => wordView(w)), lessons: await lessonsForPicker() })
  } catch (err) { fail(res, err, 'Learning practice') }
}

async function lessonsForPicker() {
  const rows = await LearningWord.aggregate([{ $match: { active: true, qaidaLesson: { $ne: null } } }, { $group: { _id: '$qaidaLesson', n: { $sum: 1 } } }, { $sort: { _id: 1 } }])
  return rows.map(r => ({ lesson: r._id, title: QAIDA_LESSON_TITLES[r._id] || `Lesson ${r._id}`, words: r.n }))
}

// POST /practice { mode: practice|timed, answers, timeMs } — scored; saved
// on the student's record when a student account plays it.
export async function submitPractice(req, res) {
  try {
    const mode = req.body?.mode === 'timed' ? 'timed' : 'practice'
    const answers = Array.isArray(req.body?.answers) ? req.body.answers.slice(0, 30) : []
    // One entry per word: a repeated word can't pad the round.
    const ids = [...new Set(answers.map(a => a?.wordId).filter(isId).map(String))]
    if (!ids.length) return res.status(400).json({ error: 'No answers' })
    const found = await LearningWord.find({ _id: { $in: ids } }).lean()
    const byId = new Map(found.map(w => [String(w._id), w]))
    const words = ids.map(id => byId.get(String(id))).filter(Boolean)
    const result = scoreRound(words, answers)
    let saved = null
    if (isStudentAccount(req)) {
      saved = await LearningAttempt.create({
        studentId: req.user.linkedStudentId, mode, status: 'finished', finishedAt: new Date(),
        timeMs: clampInt(req.body?.timeMs, 0, 3_600_000, 0), ...result,
      })
    }
    res.json({ ...result, saved: Boolean(saved), attemptId: saved?._id || null })
  } catch (err) { fail(res, err, 'Learning practice submit') }
}

// GET /mine — the signed-in student's own rounds and tests.
export async function getMine(req, res) {
  try {
    const studentId = req.user?.linkedStudentId
    if (!studentId) return res.json({ attempts: [], tests: [] })
    const [attempts, tests] = await Promise.all([
      LearningAttempt.find({ studentId, status: 'finished' }).sort({ createdAt: -1 }).limit(30).lean(),
      LearningTest.find({ studentId, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).limit(10).lean(),
    ])
    res.json({
      attempts: attempts.map(attemptView),
      tests: tests.filter(t => t.attemptsUsed < t.attemptsAllowed).map(t => ({ _id: t._id, token: t.token, title: t.title, expiresAt: t.expiresAt, words: t.wordIds.length, timeLimitSec: t.timeLimitSec })),
    })
  } catch (err) { fail(res, err, 'Learning mine') }
}

// ── Test links (learning.assign) ──────────────────────────────────────────

async function inScope(req, studentId) {
  const scope = await viewerStudentScope(req)
  return scope === null || scope.includes(String(studentId))
}

const testView = (t, student) => ({
  _id: t._id, token: t.token, title: t.title, studentId: t.studentId,
  student: student ? { _id: student._id, name: student.name, rollNo: student.rollNo || '' } : undefined,
  words: t.wordIds?.length || 0, lessons: t.lessons || [], timeLimitSec: t.timeLimitSec,
  attemptsAllowed: t.attemptsAllowed, attemptsUsed: t.attemptsUsed, expiresAt: t.expiresAt,
  revokedAt: t.revokedAt || null, bestScore: t.bestScore ?? null, lastAttemptAt: t.lastAttemptAt || null, createdAt: t.createdAt,
  state: testState(t),
})
function testState(t, now = Date.now()) {
  if (t.revokedAt) return 'revoked'
  if (new Date(t.expiresAt).getTime() <= now) return 'expired'
  if (t.attemptsUsed >= t.attemptsAllowed) return 'used'
  return 'open'
}

// POST /tests { studentId, lessons[], count, timeLimitSec, attemptsAllowed, expiresInDays, title }
export async function createTest(req, res) {
  try {
    const b = req.body || {}
    if (!isId(b.studentId)) return res.status(400).json({ error: 'Pick a student' })
    const student = await Student.findById(b.studentId).select('name rollNo status').lean()
    if (!student || student.status === 'left') return res.status(404).json({ error: 'Student not found' })
    if (!(await inScope(req, student._id))) return res.status(403).json({ error: 'You can only send tests to your own students' })
    const lessons = lessonList(b.lessons)
    const count = clampInt(b.count, 3, 30, 10)
    const words = await pickWords({ lessons, count })
    if (words.length < 3) return res.status(422).json({ error: 'Not enough words in those lessons — pick more lessons.', code: 'too_few' })
    const days = clampInt(b.expiresInDays, 1, 60, 7)
    const test = await LearningTest.create({
      token: crypto.randomBytes(12).toString('base64url'),
      studentId: student._id,
      title: String(b.title || '').trim().slice(0, 80) || (lessons.length === 1 ? `${QAIDA_LESSON_TITLES[lessons[0]] || `Lesson ${lessons[0]}`} — joining test` : 'Letter-joining test'),
      wordIds: words.map(w => w._id),
      lessons,
      timeLimitSec: clampInt(b.timeLimitSec, 0, 3600, 0),
      attemptsAllowed: clampInt(b.attemptsAllowed, 1, 10, 1),
      expiresAt: new Date(Date.now() + days * 86400_000),
      assignedBy: req.user._id,
    })
    await logActivity({ level: 'info', category: 'learning', action: 'learning_test_created', message: `Letter-joining test for ${student.name}`, req, meta: { testId: test._id } }).catch(() => {})
    res.status(201).json(testView(test.toObject(), student))
  } catch (err) { fail(res, err, 'Create learning test') }
}

// GET /tests?studentId= — test links (a tutor's: their own students only).
export async function listTests(req, res) {
  try {
    const scope = await viewerStudentScope(req)
    const q = {}
    if (req.query.studentId) {
      if (!isId(req.query.studentId)) return res.json({ records: [] })
      if (scope !== null && !scope.includes(String(req.query.studentId))) return res.status(403).json({ error: 'You can only see your own students' })
      q.studentId = oid(req.query.studentId)
    } else if (scope !== null) q.studentId = { $in: scope.map(oid) }
    const tests = await LearningTest.find(q).sort({ createdAt: -1 }).limit(200).lean()
    const students = await Student.find({ _id: { $in: tests.map(t => t.studentId) } }).select('name rollNo').lean()
    const byId = new Map(students.map(s => [String(s._id), s]))
    res.json({ records: tests.map(t => testView(t, byId.get(String(t.studentId)))) })
  } catch (err) { fail(res, err, 'List learning tests') }
}

// POST /tests/:id/revoke — the link stops working.
export async function revokeTest(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Test not found' })
    const t = await LearningTest.findById(req.params.id)
    if (!t) return res.status(404).json({ error: 'Test not found' })
    if (!(await inScope(req, t.studentId))) return res.status(403).json({ error: 'You can only change your own students’ tests' })
    if (!t.revokedAt) { t.revokedAt = new Date(); await t.save() }
    res.json(testView(t.toObject()))
  } catch (err) { fail(res, err, 'Revoke learning test') }
}

// GET /students/:studentId/results — the "Practice & tests" tab on the student record.
export async function getStudentResults(req, res) {
  try {
    const { studentId } = req.params
    if (!isId(studentId)) return res.status(404).json({ error: 'Student not found' })
    if (!(await inScope(req, studentId))) return res.status(403).json({ error: 'You can only see your own students' })
    const [attempts, tests] = await Promise.all([
      LearningAttempt.find({ studentId, status: 'finished' }).sort({ createdAt: -1 }).limit(50).lean(),
      LearningTest.find({ studentId }).sort({ createdAt: -1 }).limit(30).lean(),
    ])
    const scores = attempts.map(a => a.score).filter(n => n != null)
    const tested = attempts.filter(a => a.mode === 'test')
    res.json({
      summary: {
        rounds: attempts.length,
        tests: tested.length,
        average: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
        best: scores.length ? Math.max(...scores) : null,
        letterErrors: attempts.reduce((n, a) => n + (a.letterErrors || 0), 0),
        harakatErrors: attempts.reduce((n, a) => n + (a.harakatErrors || 0), 0),
      },
      attempts: attempts.map(attemptView),
      tests: tests.map(t => testView(t)),
    })
  } catch (err) { fail(res, err, 'Learning results') }
}

// ── Public test link (/api/learning/t/:token) ─────────────────────────────

const TOKEN = /^[A-Za-z0-9_-]{12,40}$/
const GRACE_MS = 20_000

async function findTest(token) {
  if (!TOKEN.test(String(token || ''))) return null
  return LearningTest.findOne({ token })
}
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || ''

// GET /t/:token — what the link page shows before starting.
export async function getPublicTest(req, res) {
  try {
    const t = await findTest(req.params.token)
    if (!t) return res.status(404).json({ error: 'This test link is not valid.', code: 'not_found' })
    const student = await Student.findById(t.studentId).select('name').lean()
    const open = await LearningAttempt.findOne({ testId: t._id, status: 'started' }).select('_id').lean()
    res.json({
      title: t.title, studentName: firstName(student?.name), words: t.wordIds.length,
      timeLimitSec: t.timeLimitSec, attemptsAllowed: t.attemptsAllowed,
      attemptsLeft: Math.max(0, t.attemptsAllowed - t.attemptsUsed), expiresAt: t.expiresAt,
      state: open && testState(t) !== 'revoked' && testState(t) !== 'expired' ? 'open' : testState(t),
      inProgress: Boolean(open), bestScore: t.bestScore ?? null,
    })
  } catch (err) { fail(res, err, 'Public learning test') }
}

const stillRunning = (a, t, now = Date.now()) =>
  t.timeLimitSec ? now - new Date(a.startedAt).getTime() <= t.timeLimitSec * 1000 + GRACE_MS : now - new Date(a.startedAt).getTime() <= 3 * 3600_000

// POST /t/:token/start — uses an attempt (or resumes the one already open).
export async function startPublicTest(req, res) {
  try {
    const t = await findTest(req.params.token)
    if (!t) return res.status(404).json({ error: 'This test link is not valid.', code: 'not_found' })
    const state = testState(t)
    if (state === 'revoked') return res.status(410).json({ error: 'Your teacher has closed this test.', code: 'revoked' })
    if (state === 'expired') return res.status(410).json({ error: 'This test link has expired.', code: 'expired' })

    let attempt = await LearningAttempt.findOne({ testId: t._id, status: 'started' })
    if (attempt && !stillRunning(attempt, t)) {
      // Time ran out with the tab closed: it counts as handed in with nothing answered.
      await finishAttempt(attempt, t, [])
      attempt = null
    }
    if (!attempt) {
      const claimed = await LearningTest.findOneAndUpdate(
        { _id: t._id, revokedAt: null, expiresAt: { $gt: new Date() }, $expr: { $lt: ['$attemptsUsed', '$attemptsAllowed'] } },
        { $inc: { attemptsUsed: 1 } },
        { new: true },
      )
      if (!claimed) return res.status(409).json({ error: 'You have used all your tries for this test.', code: 'used' })
      try {
        attempt = await LearningAttempt.create({ studentId: t.studentId, testId: t._id, mode: 'test', status: 'started', startedAt: new Date(), total: t.wordIds.length })
      } catch (err) {
        // Start tapped twice at once: one open try per test (unique index) —
        // give the try back and resume the one that won.
        if (err?.code !== 11000) throw err
        await LearningTest.updateOne({ _id: t._id }, { $inc: { attemptsUsed: -1 } })
        attempt = await LearningAttempt.findOne({ testId: t._id, status: 'started' })
        if (!attempt) throw err
      }
    }
    const found = await LearningWord.find({ _id: { $in: t.wordIds } }).lean()
    const byId = new Map(found.map(w => [String(w._id), w]))
    const words = t.wordIds.map(id => byId.get(String(id))).filter(Boolean).map(w => wordView(w, { hint: false }))
    res.json({ attemptId: attempt._id, startedAt: attempt.startedAt, serverNow: new Date(), timeLimitSec: t.timeLimitSec, words })
  } catch (err) { fail(res, err, 'Start learning test') }
}

async function finishAttempt(attempt, t, answers) {
  const found = await LearningWord.find({ _id: { $in: t.wordIds } }).lean()
  const byId = new Map(found.map(w => [String(w._id), w]))
  const words = t.wordIds.map(id => byId.get(String(id))).filter(Boolean)
  const result = scoreRound(words, answers)
  const now = new Date()
  const elapsed = now - new Date(attempt.startedAt)
  attempt.set({
    ...result, status: 'finished', finishedAt: now, timeMs: t.timeLimitSec ? Math.min(elapsed, t.timeLimitSec * 1000) : elapsed,
    late: Boolean(t.timeLimitSec && elapsed > t.timeLimitSec * 1000 + GRACE_MS),
  })
  await attempt.save()
  await LearningTest.updateOne({ _id: t._id }, { $max: { bestScore: result.score }, $set: { lastAttemptAt: now } })
  return attempt
}

// POST /t/:token/finish { attemptId, answers } — scored here; a late hand-in is kept but flagged.
export async function finishPublicTest(req, res) {
  try {
    const t = await findTest(req.params.token)
    if (!t) return res.status(404).json({ error: 'This test link is not valid.', code: 'not_found' })
    if (!isId(req.body?.attemptId)) return res.status(400).json({ error: 'Start the test first' })
    // Claim the attempt so a double tap can't score it twice.
    const attempt = await LearningAttempt.findOneAndUpdate(
      { _id: req.body.attemptId, testId: t._id, status: 'started' },
      { $set: { status: 'finished', finishedAt: new Date() } },
      { new: true },
    )
    if (!attempt) {
      const done = await LearningAttempt.findOne({ _id: req.body.attemptId, testId: t._id }).lean()
      if (done?.status === 'finished' && done.score != null) return res.json(attemptView(done))
      if (done?.status === 'finished') return res.status(409).json({ error: 'Your answers are being marked — one moment.', code: 'marking' })
      return res.status(404).json({ error: 'Start the test first' })
    }
    const answers = Array.isArray(req.body?.answers) ? req.body.answers.slice(0, 30) : []
    let finished
    try {
      finished = await finishAttempt(attempt, t, answers)
    } catch (err) {
      // Marking failed after the claim: reopen the try so the hand-in can be sent again.
      await LearningAttempt.updateOne({ _id: attempt._id, score: null }, { $set: { status: 'started' }, $unset: { finishedAt: 1 } })
      throw err
    }
    res.json(attemptView(finished.toObject()))
  } catch (err) { fail(res, err, 'Finish learning test') }
}
