// Smoke test for Phase 2 D1 — monthly parent reports.
//
// Covers:
//   • the plain report written from the numbers (English and Urdu) and the
//     checks on the AI's answer (no invented numbers, Urdu must be Urdu)
//   • making the month's drafts: active students with a class or lesson that
//     month only, existing reports never touched, the tutor told; the numbers
//     (classes held / missed by the student / excused, attendance, words,
//     quality, marks, exams)
//   • the AI: no key → the plain report stays (ai off); a good answer becomes
//     the report; an answer with invented numbers is refused; a person's
//     edits always win over a late AI answer; Urdu
//   • who sees and changes what: a tutor only their own students' reports and
//     only until approved; the office approves, takes back, marks sent (by
//     hand, never sends); a sent report is kept
//   • the student account reads only its own approved reports
//   • the 1st-of-month job: off by default, once a month, after 9 AM PKT; a
//     server asleep on the 1st still drafts the month later on
//   • fixes (Dec 2026): every number in the AI text (any digits) must be a real
//     figure and "X of Y" a true pair; a busy AI leaves the report waiting (not
//     failed) until its retry time; a redraft mid-answer never gets the older
//     answer; bad months are 400; who may edit is sent to the screen; /mine is
//     trimmed for the family
//
// Runs against a THROWAWAY database (dbName hidaya_parent_report_smoke) and
// drops it. AI providers are stubbed. Run: node scripts/smoke-parent-report.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'

delete process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEYS
delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEYS
delete process.env.OPENAI_API_KEY; delete process.env.OPENAI_API_KEYS; delete process.env.OPENAI_BASE_URL

const { default: User } = await import('../models/User.js')
const { default: Role } = await import('../models/Role.js')
const { default: Student } = await import('../models/Student.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSlot } = await import('../models/ClassSlot.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: LessonEntry } = await import('../models/LessonEntry.js')
const { default: Assessment } = await import('../models/Assessment.js')
const { default: AssessmentTemplate } = await import('../models/AssessmentTemplate.js')
const { default: Notification } = await import('../models/Notification.js')
const { default: ParentReport } = await import('../models/ParentReport.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { fallbackBody, checkAiBody, monthRange, drainPending, runParentReportJob } = await import('../services/parentReport.js')
const { resetCoachAiHealth } = await import('../services/coachAi.js')
const { default: portalParentReportRoutes } = await import('../routes/portalParentReportRoutes.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

// ── The AI, stubbed ─────────────────────────────────────────────────────────
const realFetch = globalThis.fetch
let aiMode = 'good'
let lastAnswer = null
const aiCalls = []
let lastBody = null
let onAnswer = null // one-shot hook run while the "AI" is answering
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const completion = (text) => json(200, { choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } })
const AI = {
  good: { summary: 'Ahmed attended 10 classes this month and read 90 new words with care. His teacher is pleased with his effort.', strengths: ['Reads with care', 'Comes to class on time'], to_improve: ['Practise the marked words'], home_tips: ['Listen to him read daily', 'Praise his effort'] },
  invent: { summary: 'Ahmed attended 27 classes this month and read 900 new words with great care.', strengths: [], to_improve: [], home_tips: [] },
  urdu: { summary: 'احمد نے اس مہینے 10 کلاسیں لیں اور 90 نئے الفاظ پڑھے۔ ان کی محنت قابل تعریف ہے۔', strengths: ['توجہ سے پڑھتے ہیں'], to_improve: ['نشان زدہ الفاظ کی مشق کریں'], home_tips: ['روزانہ سنیں', 'حوصلہ افزائی کریں'] },
}
globalThis.fetch = async (input, init = {}) => {
  const url = String(input)
  const provider = url.includes('groq.com') ? 'groq' : url.includes('googleapis.com') ? 'gemini' : url.includes('api.openai.com') ? 'openai' : null
  if (!provider) return realFetch(input, init)
  aiCalls.push(provider)
  lastBody = JSON.parse(init.body)
  if (aiMode === 'busy') return new Response(JSON.stringify({ error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'Content-Type': 'application/json', 'retry-after': '120' } })
  if (onAnswer) { const f = onAnswer; onAnswer = null; await f() }
  const mode = aiMode === 'english_for_urdu' ? 'good' : aiMode
  // Answer from the facts in the prompt, like a real model would.
  const facts = JSON.parse((JSON.parse(init.body).messages[1].content.match(/<facts>\s*([\s\S]*?)\s*<\/facts>/) || [])[1] || '{}')
  const answer = { ...AI[mode] }
  if (mode === 'good') answer.summary = `${facts.student} attended ${facts.classes_held} classes this month and read with care. The teacher is pleased with the effort.`
  if (mode === 'urdu') answer.summary = `${facts.student} نے اس مہینے ${facts.classes_held} کلاسیں لیں۔ ان کی محنت قابل تعریف ہے۔`
  lastAnswer = answer
  return completion(JSON.stringify(answer))
}

// ── Mongo + API ─────────────────────────────────────────────────────────────
const SMOKE_DB = 'hidaya_parent_report_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await ParentReport.init()

const app = express()
app.use(express.json())
app.use('/api/portal/parent-reports', portalParentReportRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api/portal/parent-reports`
const tokenFor = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function call(user, method, path, body) {
  const res = await realFetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(user)}` },
    body: body ? JSON.stringify(body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch { /* empty body */ }
  return { status: res.status, data }
}

const Y = 2026, M = 10 // October 2026 — a month that has ended
const day = (d) => new Date(`2026-10-${String(d).padStart(2, '0')}T00:00:00Z`)

try {
  console.log('\nThe plain report and the AI checks')
  const sample = { month: 'October 2026', studentName: 'Ahmed Khan', classes: { held: 10, missed: 2, excused: 1, late: 0 }, attendanceRate: 83, words: { new: 90, revision: 0, total: 90 }, lessons: 3, quality: { good: 1, excellent: 1, not_good: 1 }, mistakes: 2, latest: 'Al-Baqarah 1–5', tests: [{ name: 'Monthly test', score: 82 }] }
  const en = fallbackBody(sample)
  ok(/Ahmed attended 10 of 12 classes in October 2026 \(83% attendance\)/.test(en.summary) && en.strengths.some(s => /82%/.test(s)) && en.improve.some(s => /2 classes were missed/.test(s)), 'English: classes, attendance, the exam and what to work on', en)
  const ur = fallbackBody(sample, 'ur')
  ok(/اکتوبر 2026/.test(ur.summary) && /12 میں سے 10/.test(ur.summary) && ur.improve.some(s => s.startsWith('ایک سبق')), 'Urdu: month name in Urdu, one lesson is ایک سبق', ur)
  const hard = { ...sample, attendanceRate: 60, quality: { not_good: 2 }, tests: [] }
  const hardEn = fallbackBody(hard), hardUr = fallbackBody(hard, 'ur')
  ok(hardEn.strengths.length === 1 && /Read 90 new words/.test(hardEn.strengths[0]) && hardUr.strengths.length === 1, 'a hard month still has one thing that went well (from the real numbers)', hardEn.strengths)
  ok(monthRange(2028, 2).to === '2028-02-29' && monthRange(2026, 10).from === '2026-10-01', 'month ranges (leap February)')
  ok(checkAiBody(AI.good, sample, 'en') && !checkAiBody({ ...AI.good, summary: 'Ahmed came to 27 classes and read 900 new words this month.' }, sample, 'en'), 'an AI answer with numbers the data hasn\'t got is refused')
  ok(!checkAiBody(AI.good, sample, 'ur') && checkAiBody(AI.urdu, sample, 'ur'), 'an Urdu report must be in Urdu script')
  ok(!checkAiBody({ summary: 'Short.' }, sample, 'en'), 'an empty-ish answer is refused')
  const say = (summary) => checkAiBody({ ...AI.good, summary }, sample, 'en')
  ok(!say('Ahmed came to 7 classes this month and read with care.'), 'a small wrong number (7 classes) is refused too')
  ok(say('Ahmed attended 10 of 12 classes this month and read with care.') && say('Ahmed missed 2 of 12 classes but read 90 new words.'), 'true "X of Y" pairs pass')
  ok(!say('Ahmed attended 5 of 12 classes this month and read with care.') && !say('Ahmed attended 10 of 13 lessons, reading 2 of 3 well, and 12 of 10 more.'), 'a false "X of Y" is refused even when both numbers exist elsewhere')
  const six = { ...sample, classes: { held: 6, missed: 2, excused: 0, late: 0 }, attendanceRate: 75 }
  ok(!checkAiBody({ ...AI.urdu, summary: 'احمد نے اس مہینے ۶ میں سے ۴ کلاسیں لیں۔ ان کی محنت قابل تعریف ہے۔' }, six, 'ur') && checkAiBody({ ...AI.urdu, summary: 'احمد نے اس مہینے ۸ میں سے ۶ کلاسیں لیں۔ ان کی محنت قابل تعریف ہے۔' }, six, 'ur'), 'Urdu digits are checked: "4 of 6" refused, "6 of 8" kept (the real case)')
  ok(!checkAiBody({ ...AI.urdu, summary: 'احمد نے اس مہینے ٧ کلاسیں لیں۔ ان کی محنت قابل تعریف ہے۔' }, sample, 'ur'), 'Arabic-Indic digits are checked too')
  ok(!checkAiBody({ ...AI.good, summary: 'Ahmed attended 1234 classes this month, the teacher said.' }, { ...sample, teachers: [{ tutorId: '65a1234b5c6d7e8f90123456', name: 'T' }], tests: [{ name: 'Monthly test', score: 82, date: '2026-10-30T00:00:00.000Z' }] }, 'en'), 'ids and timestamps in the data are not "known numbers"')

  console.log('\nSetting up')
  const roles = {}
  for (const key of ['admin', 'coordinator', 'qcm', 'tutor', 'student']) roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  const mkUser = (n, role) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id] })
  const admin = await mkUser('admin', 'admin')
  const coord = await mkUser('coord', 'coordinator')
  const qcm = await mkUser('qcm', 'qcm')
  const uA = await mkUser('tutora', 'tutor'), uB = await mkUser('tutorb', 'tutor')
  const tA = await TutorProfile.create({ tutorId: 'T-A', userId: uA._id, name: 'Tutor A' })
  const tB = await TutorProfile.create({ tutorId: 'T-B', userId: uB._id, name: 'Tutor B' })
  uA.linkedTutorId = tA._id; await uA.save()
  uB.linkedTutorId = tB._id; await uB.save()
  const stUser = await mkUser('student1', 'student')
  const s1 = await Student.create({ name: 'Ahmed Khan', rollNo: 'HID-1', status: 'active', userId: stUser._id })
  stUser.linkedStudentId = s1._id; await stUser.save()
  const s2 = await Student.create({ name: 'Bilal Raza', rollNo: 'HID-2', status: 'active' })
  const s3 = await Student.create({ name: 'Quiet Month', rollNo: 'HID-3', status: 'active' })
  const s4 = await Student.create({ name: 'Has Left', rollNo: 'HID-4', status: 'left' })
  await ClassSlot.create({ studentId: s1._id, tutorId: tA._id, dayOfWeek: 1, startTime: '21:00' })
  await ClassSlot.create({ studentId: s2._id, tutorId: tB._id, dayOfWeek: 2, startTime: '21:00' })
  await ClassSlot.create({ studentId: s3._id, tutorId: tA._id, dayOfWeek: 3, startTime: '21:00' })
  const sess = (s, t, d, status, extra = {}) => ClassSession.create({ studentId: s._id, tutorId: t._id, date: day(d), scheduledStart: '21:00', scheduledEnd: '21:30', status, ...extra })
  for (let d = 1; d <= 10; d++) await sess(s1, tA, d, 'completed', { attendance: 'on_time' })
  await sess(s1, tA, 12, 'missed', { missedReason: 'student_absent' })
  await sess(s1, tA, 13, 'missed', { missedReason: 'student_absent' })
  await sess(s1, tA, 14, 'missed', { missedReason: 'tutor_absent' })
  for (let d = 1; d <= 4; d++) await sess(s2, tB, d, 'completed', { attendance: 'on_time' })
  await sess(s4, tB, 5, 'completed')
  const ref = (a, b) => ({ kind: 'quran', surah: 2, ayahFrom: a, ayahTo: b })
  await LessonEntry.create({ studentId: s1._id, tutorId: tA._id, date: day(2), schemaVersion: 2, quality: 'good', items: [{ ref: ref(1, 5), words: 30, quality: 'good' }] })
  await LessonEntry.create({ studentId: s1._id, tutorId: tA._id, date: day(3), schemaVersion: 2, quality: 'excellent', items: [{ ref: ref(6, 10), words: 30, quality: 'excellent' }] })
  await LessonEntry.create({ studentId: s1._id, tutorId: tA._id, date: day(4), schemaVersion: 2, quality: 'not_good', items: [{ ref: ref(11, 15), words: 30, quality: 'not_good', mistakes: [{ verseKey: '2:11', position: 1, kind: 'letter' }, { verseKey: '2:12', position: 2, kind: 'harakat' }] }] })
  await LessonEntry.create({ studentId: s1._id, tutorId: tA._id, date: new Date('2026-11-02T00:00:00Z'), schemaVersion: 2, quality: 'good', items: [{ ref: ref(16, 20), words: 30 }] }) // next month: not counted
  const tpl = await AssessmentTemplate.create({ name: 'Monthly test', sections: [] })
  await Assessment.create({ studentId: s1._id, templateId: tpl._id, date: day(30), overallScore: 82 })

  console.log('\nMaking the drafts (no AI key)')
  let r = await call(uA, 'POST', '/generate', { year: Y, month: M })
  ok(r.status === 403, 'a tutor can\'t make the month\'s reports')
  r = await call(coord, 'POST', '/generate', { year: 2099, month: 1 })
  ok(r.status === 400, 'a month that hasn\'t started is refused')
  r = await call(coord, 'POST', '/generate', { year: Y, month: M })
  ok(r.status === 200 && r.data.created === 2 && r.data.skipped === 1, 'two made; a student with nothing that month skipped; left students not considered', r.data)
  await drainPending()
  const rep1 = await ParentReport.findOne({ studentId: s1._id }).lean()
  const rep2 = await ParentReport.findOne({ studentId: s2._id }).lean()
  const d1 = rep1.data
  ok(d1.classes.held === 10 && d1.classes.missed === 2 && d1.classes.excused === 1 && d1.attendanceRate === 83, 'classes: 10 held, 2 missed by the student, 1 excused (tutor absent), 83%', d1.classes)
  ok(d1.words.new === 90 && d1.lessons === 3 && d1.quality.not_good === 1 && d1.mistakes === 2, 'October\'s words, lessons, quality and marks only', { w: d1.words, l: d1.lessons })
  ok(d1.tests.length === 1 && d1.tests[0].score === 82 && d1.tests[0].name === 'Monthly test', 'the month\'s exam')
  ok(String(rep1.tutorId) === String(tA._id) && String(rep2.tutorId) === String(tB._id), 'each report goes to the tutor who taught most')
  ok(rep1.ai.status === 'off' && /attended 10 of 12/.test(rep1.body.summary) && rep1.status === 'draft', 'no AI key: the plain report stands, AI marked off', rep1.ai)
  ok(await Notification.countDocuments({ type: 'parent_report', userId: uA._id }) === 1, 'the tutor is told reports are ready to check')
  r = await call(coord, 'POST', '/generate', { year: Y, month: M })
  ok(r.data.created === 0, 'making them again touches nothing')

  console.log('\nThe AI')
  process.env.GROQ_API_KEY = 'gsk_test'; process.env.GEMINI_API_KEY = 'gem_test'
  resetCoachAiHealth()
  aiMode = 'good'
  r = await call(admin, 'POST', `/${rep1._id}/redraft`, {})
  ok(r.status === 200 && ['pending', 'working'].includes(r.data.ai.status), 'redraft: fresh numbers, AI queued', r.data?.ai)
  await drainPending()
  let doc = await ParentReport.findById(rep1._id).lean()
  ok(doc.ai.status === 'ready' && doc.body.summary === 'Ahmed attended 10 classes this month and read with care. The teacher is pleased with the effort.' && doc.body.homeTips.length === 2 && ['groq', 'gemini'].includes(doc.ai.provider), 'a good AI answer becomes the report', doc.ai)
  // With the client's paid OpenAI key, reports are written by it first.
  process.env.OPENAI_API_KEY = 'sk_test'
  resetCoachAiHealth()
  aiCalls.length = 0
  await call(admin, 'POST', `/${rep1._id}/redraft`, {})
  await drainPending()
  doc = await ParentReport.findById(rep1._id).lean()
  ok(doc.ai.status === 'ready' && doc.ai.provider === 'openai' && aiCalls[0] === 'openai' && lastBody.max_completion_tokens > 0 && lastBody.response_format?.type === 'json_schema' && !lastBody.max_tokens, 'OPENAI_API_KEY set: OpenAI writes the report first', { ai: doc.ai, calls: aiCalls })
  delete process.env.OPENAI_API_KEY
  resetCoachAiHealth()

  aiMode = 'invent'
  aiCalls.length = 0
  await call(admin, 'POST', `/${rep2._id}/redraft`, {})
  await drainPending()
  doc = await ParentReport.findById(rep2._id).lean()
  ok(doc.ai.status === 'failed' && /attended 4 of 4/.test(doc.body.summary) && aiCalls.includes('gemini'), 'invented numbers: both providers tried, refused, the plain report stays', { ai: doc.ai, calls: aiCalls })

  // A person's edits win over a late AI answer.
  await ParentReport.updateOne({ _id: rep2._id }, { $set: { 'ai.status': 'pending' } })
  r = await call(uB, 'PATCH', `/${rep2._id}`, { body: { summary: 'Bilal had a steady month and joined all four classes.', strengths: 'Always on time\nListens well\n', improve: [], homeTips: 'Read together' } })
  ok(r.status === 200 && r.data.status === 'edited' && r.data.body.strengths.length === 2 && r.data.body.homeTips[0] === 'Read together', 'the tutor edits their student\'s report (lines → points)', r.data?.body)
  aiMode = 'good'
  await drainPending()
  doc = await ParentReport.findById(rep2._id).lean()
  ok(doc.body.summary.startsWith('Bilal had a steady month') && doc.ai.body?.summary?.startsWith('Bilal attended 4 classes'), 'a late AI answer is kept aside, the tutor\'s text stays', { body: doc.body.summary, ai: doc.ai })

  console.log('\nWho sees and changes what')
  r = await call(uA, 'GET', `/?year=${Y}&month=${M}`)
  ok(r.status === 200 && r.data.rows.length === 1 && r.data.rows[0].student.name === 'Ahmed Khan' && r.data.settings === undefined, 'a tutor sees only their own students\' reports')
  ok((await call(uA, 'GET', `/${rep2._id}`)).status === 404 && (await call(uA, 'PATCH', `/${rep2._id}`, { body: { summary: 'x'.repeat(30) } })).status === 404, 'another tutor\'s student: not found')
  r = await call(qcm, 'GET', `/?year=${Y}&month=${M}`)
  ok(r.status === 200 && r.data.rows.length === 2 && r.data.counts.edited === 1 && r.data.counts.draft === 1, 'oversight sees all, with counts per status', r.data?.counts)
  ok((await call(qcm, 'PATCH', `/${rep1._id}`, { body: { summary: 'y'.repeat(30) } })).status === 403, 'reading isn\'t changing (no lesson.log, no report.generate)')
  ok((await call(uA, 'POST', `/${rep1._id}/approve`)).status === 403, 'a tutor can\'t approve')
  ok((await call(uA, 'PATCH', `/${rep1._id}`, { body: { summary: '' } })).status === 400, 'a report needs a summary')
  r = await call(coord, 'POST', `/${rep1._id}/approve`)
  ok(r.status === 200 && r.data.status === 'approved' && r.data.approvedBy === 'coord', 'the office approves')
  ok(await Notification.countDocuments({ type: 'parent_report', userId: stUser._id }) === 1, 'the student\'s account is told it\'s ready')
  r = await call(uA, 'PATCH', `/${rep1._id}`, { body: { summary: 'Tutor changes after approval are refused.' } })
  ok(r.status === 409 && r.data.code === 'approved', 'the tutor can\'t change it once approved')
  r = await call(admin, 'PATCH', `/${rep1._id}`, { body: { ...AI.good, summary: 'The office fixed one word in an approved report.' } })
  ok(r.status === 200 && r.data.status === 'approved', 'the office can still correct it (stays approved)')
  ok((await call(admin, 'POST', `/${rep1._id}/redraft`)).status === 409, 'no redraft once approved')

  console.log('\nThe student\'s own view')
  r = await call(stUser, 'GET', '/mine')
  ok(r.status === 200 && r.data.reports.length === 1 && r.data.reports[0].body.summary.startsWith('The office fixed') && r.data.reports[0].sentVia === undefined, 'the student reads their approved report')
  ok((await call(stUser, 'GET', `/?year=${Y}&month=${M}`)).status === 403 && (await call(stUser, 'GET', `/${rep1._id}`)).status === 403, 'and nothing else')
  ok((await call(uA, 'GET', '/mine')).data.reports.length === 0, '/mine is empty for staff')

  console.log('\nSent by hand')
  ok((await call(coord, 'POST', `/${rep2._id}/sent`)).status === 409, 'not approved → can\'t be marked sent')
  r = await call(coord, 'POST', `/${rep1._id}/sent`, { note: 'To mother' })
  ok(r.status === 200 && r.data.status === 'sent' && r.data.sentVia.length === 1 && r.data.sentVia[0].by === 'coord' && r.data.sentVia[0].channel === 'whatsapp_phone', 'marked sent by hand, with who and when')
  r = await call(coord, 'POST', `/${rep1._id}/sent`)
  ok(r.data.sentVia.length === 2, 'a second send is recorded too')
  ok((await call(admin, 'DELETE', `/${rep1._id}`)).status === 409 && (await call(admin, 'POST', `/${rep1._id}/unapprove`)).status === 409, 'a sent report is kept and can\'t be taken back')
  ok((await call(admin, 'PATCH', `/${rep1._id}`, { body: { summary: 'Changing a sent report is refused.' } })).status === 409, 'or changed')

  console.log('\nUrdu')
  aiMode = 'urdu'
  r = await call(admin, 'POST', `/${rep2._id}/redraft`, { lang: 'ur' })
  ok(r.status === 200 && r.data.lang === 'ur' && /کلاسیں/.test(r.data.body.summary), 'redraft in Urdu: the plain Urdu report first')
  await drainPending()
  doc = await ParentReport.findById(rep2._id).lean()
  ok(doc.ai.status === 'ready' && doc.body.summary === lastAnswer.summary && /4 کلاسیں/.test(doc.body.summary), 'the AI\'s Urdu becomes the report', doc.ai)
  aiMode = 'english_for_urdu'
  await call(admin, 'POST', `/${rep2._id}/redraft`, {})
  await drainPending()
  doc = await ParentReport.findById(rep2._id).lean()
  ok(doc.ai.status === 'failed' && /کلاسیں/.test(doc.body.summary), 'English for an Urdu report is refused; the plain Urdu stays')

  console.log('\nThe 1st-of-month job')
  ok(await runParentReportJob(new Date('2026-11-01T05:00:00Z')) === null, 'off by default: nothing drafted')
  r = await call(uA, 'PUT', '/settings', { autoDraft: true })
  ok(r.status === 403, 'tutors can\'t switch it on')
  r = await call(coord, 'PUT', '/settings', { autoDraft: true, lang: 'en' })
  ok(r.status === 200 && r.data.autoDraft === true, 'the office switches it on')
  ok((await call(coord, 'DELETE', `/${rep2._id}`)).status === 200, 'a draft can be deleted')
  ok(await runParentReportJob(new Date('2026-11-01T03:00:00Z')) === null, 'not before 9 AM PKT')
  // The server was asleep on the 1st: the 3rd still drafts last month, once.
  const out = await runParentReportJob(new Date('2026-11-03T05:00:00Z'))
  ok(out?.created === 1 && await ParentReport.exists({ studentId: s2._id, year: Y, month: M }), 'missed the 1st (server asleep): a later day that month drafts last month\'s missing ones', out)
  ok(await runParentReportJob(new Date('2026-11-04T07:00:00Z')) === null, 'once a month only')
  await drainPending()
  r = await call(coord, 'GET', `/?year=${Y}&month=${M}`)
  ok(r.data.settings?.autoDraft === true && r.data.counts.sent === 1 && r.data.pendingAi === 0, 'the list shows the setting and the counts', r.data?.counts)
  ok(!(await ParentReport.exists({ studentId: s3._id })) && !(await ParentReport.exists({ studentId: s4._id })), 'still no report for a quiet month or a student who left')

  console.log('\nA busy AI waits, it does not fail')
  const rep2b = await ParentReport.findOne({ studentId: s2._id, year: Y, month: M })
  resetCoachAiHealth()
  aiMode = 'busy'
  await call(admin, 'POST', `/${rep2b._id}/redraft`, { lang: 'en' })
  await drainPending()
  doc = await ParentReport.findById(rep2b._id).lean()
  ok(doc.ai.status === 'pending' && doc.ai.retryAfter > new Date() && !doc.ai.requestId, 'rate limited: back to pending with a retry time', doc.ai)
  r = await call(coord, 'GET', `/?year=${Y}&month=${M}`)
  ok(r.data.waitingAi === 1 && r.data.pendingAi === 0 && r.data.rows.find(x => String(x._id) === String(rep2b._id))?.ai.waitingUntil, 'the list says it is waiting for the AI, not writing or failed', { w: r.data.waitingAi, p: r.data.pendingAi })
  aiCalls.length = 0
  aiMode = 'good'
  resetCoachAiHealth()
  await drainPending()
  ok(aiCalls.length === 0 && (await ParentReport.findById(rep2b._id).lean()).ai.status === 'pending', 'not asked again before its retry time')
  await ParentReport.updateOne({ _id: rep2b._id }, { $set: { 'ai.retryAfter': new Date(Date.now() - 1000) } })
  await runParentReportJob(new Date('2026-11-20T05:00:00Z'))
  await drainPending()
  doc = await ParentReport.findById(rep2b._id).lean()
  ok(doc.ai.status === 'ready' && /^Bilal attended 4 classes/.test(doc.body.summary), 'after the wait the hourly job writes it', doc.ai)

  console.log('\nA redraft while the AI is answering')
  onAnswer = async () => { await call(admin, 'POST', `/${rep2b._id}/redraft`, { lang: 'ur' }) }
  await call(admin, 'POST', `/${rep2b._id}/redraft`, { lang: 'en' })
  await drainPending()
  doc = await ParentReport.findById(rep2b._id).lean()
  ok(doc.lang === 'ur' && /کلاسیں/.test(doc.body.summary) && !/Bilal attended/.test(doc.body.summary) && !/Bilal attended/.test(doc.ai.body?.summary || ''), 'the older English answer is dropped; the Urdu draft keeps Urdu', { body: doc.body.summary, ai: doc.ai })

  console.log('\nMonths, edit rights and the family\'s view')
  ok((await call(coord, 'GET', '/?year=2026&month=13')).status === 400 && (await call(coord, 'POST', '/generate', { year: 'x', month: 2 })).status === 400, 'a month that makes no sense is 400 (not silently last month)')
  ok((await call(coord, 'GET', '/')).status === 200, 'no month given: last month')
  r = await call(qcm, 'GET', `/?year=${Y}&month=${M}`)
  ok(r.data.rows.every(x => x.canEdit === false) && r.data.rows.every(x => x.body === undefined), 'oversight without edit rights: canEdit false on every row (the list carries no text)')
  r = await call(uB, 'GET', `/${rep2b._id}`)
  ok(r.data.canEdit === true, 'the tutor may edit their draft')
  r = await call(stUser, 'GET', '/mine')
  const mineRow = r.data.reports[0] || {}
  ok(mineRow.ai === undefined && mineRow.editedAt === undefined && mineRow.updatedAt === undefined && (mineRow.data?.teachers || []).every(t => !t.tutorId) && mineRow.body?.summary, 'the family\'s /mine has no AI notes, edit stamps or staff ids', Object.keys(mineRow))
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
