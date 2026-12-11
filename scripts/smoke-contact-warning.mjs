// Smoke test for "a phone number came up in a class" (services/classroom.js
// raiseContactWarning + utils/contactCheck.js):
//
//   - the pure detector: phone numbers (digits, Urdu digits, read out in
//     words), contact requests in English / Roman Urdu / Urdu; and what it must
//     leave alone (ayah 2:255, 8:30, dates, "page 12 line 4", counting, ayah
//     runs, "sabaq number do", "صفحہ نمبر", marks…)
//   - class chat → a contact_number alert (source chat, who tutor/student) +
//     a contact_warning notification to every active super admin / admin and
//     the tutor's own QC people; never the tutor, a student, another QC person
//     or an inactive admin; the stored chat still hides the number
//   - live transcript line → alert (source transcript); a re-sent batch and a
//     second hit within 2 minutes are one warning; a listener's line is not checked
//   - after-class AI review: a concern is only taken when its quote is really
//     in the transcript; one the live checks already caught is not repeated
//   - the class report shows the quote to monitors, and hides these alerts
//     from the tutor's own report and list
//
// Throwaway database (hidaya_contact_warning_smoke), dropped at the end.
// LiveKit and the AI are stubbed. Run: node scripts/smoke-contact-warning.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'

process.env.LIVEKIT_URL = 'wss://video.smoke.test'
process.env.LIVEKIT_API_KEY = 'APIsmoke'
process.env.LIVEKIT_API_SECRET = 'smoke-secret-that-is-long-enough-0123456789'
process.env.CLASSROOM_AI_SECRET = 'ai-smoke-secret'
process.env.CLASSROOM_FEATURES = 'all'
delete process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEYS
delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEYS
delete process.env.OPENAI_API_KEY; delete process.env.OPENAI_API_KEYS; delete process.env.OPENAI_BASE_URL
process.env.GROQ_API_KEY = 'gsk_test'

const { default: User } = await import('../models/User.js')
const { default: Role } = await import('../models/Role.js')
const { default: Student } = await import('../models/Student.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: ClassCall } = await import('../models/ClassCall.js')
const { default: ClassTranscriptLine } = await import('../models/ClassTranscriptLine.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { default: Notification } = await import('../models/Notification.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { default: portalClassroomRoutes } = await import('../routes/portalClassroomRoutes.js')
const { setRoomServiceForTests } = await import('../services/livekit.js')
const { postChat, ingestAiEvents, generateSummary, contactWarningRecipients } = await import('../services/classroom.js')
const { findContactConcern, quoteInText, sameConcern, cleanQuote } = await import('../utils/contactCheck.js')
const { resetCoachAiHealth } = await import('../services/coachAi.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

// ── LiveKit stub ──
setRoomServiceForTests({
  async createRoom(o) { return { name: o.name } },
  async updateRoomMetadata() { return {} },
  async updateParticipant() { return {} },
  async removeParticipant() {},
  async deleteRoom() {},
  async listParticipants() { return [] },
  async sendData() {},
})

// ── The AI, stubbed ──
const realFetch = globalThis.fetch
let aiAnswer = null
globalThis.fetch = async (input, init = {}) => {
  const url = String(input)
  if (!/groq\.com|googleapis\.com|api\.openai\.com/.test(url)) return realFetch(input, init)
  const content = JSON.stringify(aiAnswer)
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

const SMOKE_DB = 'hidaya_contact_warning_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([ClassCall.init(), ClassTranscriptLine.init(), ClassroomSettings.init()])

const app = express()
app.use(express.json())
app.use('/api/portal/classroom', portalClassroomRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`
const portalToken = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function http(method, path, { user } = {}) {
  const res = await realFetch(base + path, { method, headers: user ? { Authorization: `Bearer ${portalToken(user)}` } : {} })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}

const contactAlerts = async (callId) => (await ClassCall.findById(callId).lean()).alerts.filter(a => a.kind === 'contact_number')
const warningsFor = (userId) => Notification.find({ userId, type: 'contact_warning' }).lean()

try {
  // ── 1. The detector ──
  console.log('\nThe detector')
  const positives = [
    'Please send me your number', 'What is your phone number?', 'my number is 0300-1234567', 'call me at 0321 5551234',
    '+92 300 1234567', '٠٣٠٠١٢٣٤٥٦٧', 'Can you WhatsApp me after class', 'add me on whatsapp', 'Give me a call tonight', 'call me.',
    'zero three zero zero one two three four five six seven', 'mera number likh lo', 'apna number bhej do', 'number bhej dein please',
    'ammi ka number kya hai', 'sifar teen sau teen do aath saat paanch', 'میرا نمبر لکھ لیں', 'واٹس ایپ پر بات کریں',
    'مجھ سے رابطہ کریں', 'نمبر بھیج دیں', 'I can give you private classes', 'What is your contact number',
  ]
  for (const t of positives) ok(Boolean(findContactConcern(t)), `flags: ${t}`)
  const negatives = [
    'Read ayah 2:255 now', 'Class at 8:30 tomorrow', 'Today is 12-12-2026', 'page 12 line 4', 'We read 255 256 257 today',
    'one two three four five six seven eight', 'Count 1 2 3 4 5 6 7', 'sabaq number do parhein', 'page number batao',
    'صفحہ نمبر بتائیں', 'سبق نمبر تین', 'آپ کے نمبر اچھے آئے', 'You can call me teacher', 'Good job, number 5 is correct',
    'in 2025 2026 session', 'no no no no no no no', 'Contact the office if you need help', 'دفتر سے رابطہ کریں',
    'The number of ayahs is 7', 'Surah 114, 6 ayahs', 'Lesson 12 page 3 line 8', '',
  ]
  for (const t of negatives) ok(!findContactConcern(t), `leaves alone: ${t || '(empty)'}`, findContactConcern(t))
  ok(findContactConcern('my number is 0300-1234567').reason === 'number', 'digits → reason number')
  ok(findContactConcern('zero three zero zero one two three four five six seven').reason === 'spoken_number', 'words → reason spoken_number')
  ok(findContactConcern('send me your number').reason === 'request', 'asking → reason request')
  ok(cleanQuote('call me on 0300 1234567') === 'call me on [number hidden]', 'quotes hide the number', cleanQuote('call me on 0300 1234567'))
  ok(quoteInText('can you send me your number', 'Tutor: okay, can you send me your number please?'), 'quote found in the transcript')
  ok(quoteInText('can you send me you number please', 'okay\nCan you send me your number, please?\nthanks'), 'quote found roughly (a word off)')
  ok(!quoteInText('send me your number now', 'please send\nwe read surah al fatiha\nyour book has a number\nnow'), 'scattered words across the class do not count')
  ok(!quoteInText('give me your WhatsApp now', 'we read surah al fatiha and the student did well'), 'an invented quote is not found')
  ok(sameConcern('Please send me your number on WhatsApp', 'send me your number on WhatsApp'), 'same concern: one quote inside the other')
  ok(!sameConcern('send me your number', 'we will read surah yaseen tomorrow'), 'different concerns stay apart')

  // ── People ──
  const roles = {}
  for (const key of ['super_admin', 'admin', 'qcm', 'qci', 'tutor', 'student']) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key] || [], system: true })
  }
  let n = 0
  const mkUser = (name, role, extra = {}) => User.create({ email: `u${++n}@smoke.test`, password: 'Smoke@12345', displayName: name, roles: [roles[role]._id], ...extra })
  const boss = await mkUser('Sami Super', 'super_admin')
  const admin = await mkUser('Ali Admin', 'admin')
  const gone = await mkUser('Old Admin', 'admin', { status: 'suspended' })
  const qcMine = await mkUser('Qamar QCM', 'qcm')
  const qcOther = await mkUser('Iqra QCI', 'qci')
  const tUser = await mkUser('Sana Tutor', 'tutor')
  const tutor = await TutorProfile.create({ tutorId: 'T01', userId: tUser._id, name: 'Sana Tutor', qcUserIds: [qcMine._id] })
  await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })
  const student = await Student.create({ rollNo: 'HID501', name: 'Ahmed Khan', status: 'active' })
  const sUser = await mkUser('Ahmed Khan', 'student', { linkedStudentId: student._id })
  await ClassroomSettings.getSettings()
  await ClassroomSettings.updateOne({}, { $set: { enabled: true, rollout: 'all', 'transcript.tutorsSeeOwn': true } })

  const mkCall = async () => {
    const session = await ClassSession.create({ studentId: student._id, tutorId: tutor._id, status: 'started', date: new Date(), scheduledStart: '20:00', scheduledEnd: '20:30' })
    return ClassCall.create({
      sessionId: session._id, studentId: student._id, tutorId: tutor._id, roomName: `cls_${session._id}`, status: 'live',
      scheduledAt: new Date(Date.now() - 10 * 60_000), scheduledEndAt: new Date(Date.now() + 20 * 60_000),
      features: { classroom: true, attendance: true, monitor: true, transcript: true, summary: true, ai: { transcript: true } },
      participants: [
        { identity: `tutor:${tutor._id}`, kind: 'tutor', name: 'Sana Tutor', admittedAt: new Date(), intervals: [{ joinedAt: new Date() }] },
        { identity: `student:${student._id}`, kind: 'student', name: 'Ahmed', admittedAt: new Date(), intervals: [{ joinedAt: new Date() }] },
      ],
    })
  }
  const call = await mkCall()
  const caller = (kind) => ({ identity: kind === 'tutor' ? `tutor:${tutor._id}` : `student:${student._id}`, kind, room: call.roomName, call, meta: {} })

  // ── 2. Who is told ──
  console.log('\nWho is told')
  const told = (await contactWarningRecipients(tutor._id)).map(u => String(u._id)).sort()
  ok(told.join() === [boss, admin, qcMine].map(u => String(u._id)).sort().join(), 'super admin, admin and the tutor\'s QC person, nobody else', told)

  // ── 3. Class chat ──
  console.log('\nClass chat')
  const msg = await postChat(caller('tutor'), 'Please send me your number on WhatsApp')
  ok(msg?.text === 'Please send me your number on WhatsApp', 'the message is posted as usual')
  let alerts = await contactAlerts(call._id)
  ok(alerts.length === 1 && alerts[0].source === 'chat' && alerts[0].who === 'tutor', 'a contact_number alert from the chat, by the tutor', alerts)
  ok(alerts[0].identity === `tutor:${tutor._id}` && alerts[0].note === 'Please send me your number on WhatsApp', 'it keeps who and the quote', alerts[0])
  for (const [u, name] of [[boss, 'super admin'], [admin, 'admin'], [qcMine, 'assigned QC']]) {
    const w = await warningsFor(u._id)
    ok(w.length === 1 && w[0].title === 'Phone number in a class', `${name} gets one warning`, w.length)
  }
  for (const [u, name] of [[tUser, 'the tutor'], [sUser, 'the student'], [qcOther, 'another QC person'], [gone, 'a suspended admin']]) {
    ok((await warningsFor(u._id)).length === 0, `${name} gets nothing`)
  }
  const w0 = (await warningsFor(admin._id))[0]
  ok(w0.payload.callId === String(call._id) && w0.payload.source === 'chat' && w0.payload.who === 'tutor' && w0.payload.tutorName === 'Sana Tutor' && w0.payload.studentName === 'Ahmed Khan', 'the warning carries the class, source, who and names', w0.payload)
  ok(!/[–—]/.test(w0.body) && w0.body.includes('wrote in the class chat'), 'plain wording, no dashes', w0.body)

  const msg2 = await postChat(caller('student'), 'my number is 0300 1234567')
  ok(msg2.text === 'my number is [number hidden]' && msg2.masked, 'the chat still hides the number')
  alerts = await contactAlerts(call._id)
  ok(alerts.length === 1, 'a second chat hit within 2 minutes is the same warning', alerts.length)
  await postChat(caller('tutor'), 'Read page 12 line 4 again please')
  ok((await contactAlerts(call._id)).length === 1, 'an ordinary message raises nothing')
  // Two minutes later it counts again
  await ClassCall.updateOne({ _id: call._id, 'alerts.kind': 'contact_number' }, { $set: { 'alerts.$.at': new Date(Date.now() - 3 * 60_000) } })
  await postChat(caller('student'), 'my number is 0300 1234567')
  alerts = await contactAlerts(call._id)
  ok(alerts.length === 2 && alerts[1].who === 'student' && alerts[1].note === 'my number is [number hidden]', 'after 2 minutes a new warning, by the student, number hidden in the quote', alerts.map(a => a.note))

  // ── 4. Live transcript ──
  console.log('\nLive transcript')
  const at = Date.now()
  const line = (chunkId, identity, text, plus = 0) => ({ type: 'transcript', identity, text, chunkId, at: at + plus })
  const studentLine = line('c1', `student:${student._id}`, 'ammi ka number hai zero three zero zero one two three four five six seven')
  let r = await ingestAiEvents(call.roomName, [line('c0', `tutor:${tutor._id}`, 'Assalamu alaikum, open page 12 line 4'), studentLine])
  alerts = (await contactAlerts(call._id)).filter(a => a.source === 'transcript')
  ok(r.lines === 2 && alerts.length === 1 && alerts[0].who === 'student' && alerts[0].identity === `student:${student._id}`, 'a number said in class → one transcript warning, by the student', alerts)
  await ingestAiEvents(call.roomName, [studentLine])
  ok((await contactAlerts(call._id)).filter(a => a.source === 'transcript').length === 1, 'a re-sent batch warns nobody twice')
  await ingestAiEvents(call.roomName, [line('c2', `tutor:${tutor._id}`, 'Do you have WhatsApp at home?', 1000)])
  ok((await contactAlerts(call._id)).filter(a => a.source === 'transcript').length === 1, 'another hit within 2 minutes is the same warning')
  const before = (await warningsFor(admin._id)).length
  ok(before === 3, 'admin has one warning per alert so far', before)

  const call2 = await mkCall()
  await ingestAiEvents(call2.roomName, [line('o1', `obs:${qcMine._id}`, 'send me your number')])
  ok((await contactAlerts(call2._id)).length === 0, 'a listener\'s own words are not checked')
  await ingestAiEvents(call2.roomName, [line('t1', `tutor:${tutor._id}`, 'Kal milte hain, mujhe call kar lena 0312 7654321', 3000)])
  const a2 = await contactAlerts(call2._id)
  ok(a2.length === 1 && a2[0].who === 'tutor' && a2[0].note.includes('[number hidden]') && !a2[0].note.includes('7654321'), 'tutor giving a number → warning, the number hidden in the quote', a2)

  // ── 5. After-class AI review ──
  console.log('\nAfter-class review')
  await ingestAiEvents(call.roomName, [
    line('c3', `tutor:${tutor._id}`, 'Tell your mother to save my contact so we can talk later', 4000),
    line('c4', `student:${student._id}`, 'Okay teacher, I will tell her', 5000),
    line('c5', `tutor:${tutor._id}`, 'Very good, we will read surah al fatiha again tomorrow', 6000),
  ])
  resetCoachAiHealth()
  aiAnswer = {
    summary: 'The student practised Qaida and read with care.', points: ['Qaida lesson'], follow_ups: [],
    contact_concerns: [
      { who: 'student', quote: 'ammi ka number hai zero three zero zero', reason: 'The student shared a phone number.' }, // already caught live
      { who: 'tutor', quote: 'Tell your mother to save my contact so we can talk later', reason: 'The tutor asked for private contact.' }, // new
      { who: 'tutor', quote: 'Send me your mother WhatsApp number tonight', reason: 'Invented.' }, // not in the transcript
    ],
  }
  const before2 = (await contactAlerts(call._id)).length
  const summary = await generateSummary(call._id)
  ok(summary?.status === 'ready' && summary.text.includes('Qaida'), 'the summary is written as before', summary)
  const reviewed = (await contactAlerts(call._id)).filter(a => a.source === 'review')
  ok(reviewed.length === 1 && reviewed[0].who === 'tutor' && reviewed[0].note === 'Tell your mother to save my contact so we can talk later', 'only the new concern found in the transcript is raised', reviewed)
  ok((await contactAlerts(call._id)).length === before2 + 1, 'the one the live check caught and the invented one are dropped')
  await generateSummary(call._id)
  ok((await contactAlerts(call._id)).filter(a => a.source === 'review').length === 1, 'writing the summary again repeats nothing')
  aiAnswer = { summary: 'A calm class.', points: [], follow_ups: [] } // a model that leaves the field out
  ok((await generateSummary(call2._id))?.status === 'skipped', 'a call with too little said is skipped, no crash')

  // ── 6. Where it shows ──
  console.log('\nReports')
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: admin })
  const shown = (r.data?.alerts || []).filter(a => a.kind === 'contact_number')
  ok(r.status === 200 && shown.length === 4 && shown.every(a => a.note && a.source && a.who), 'the class report shows each warning with its quote, place and who', shown)
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: tUser })
  ok(r.status === 200 && !(r.data.alerts || []).some(a => a.kind === 'contact_number'), 'the tutor\'s own report does not show them', r.data?.alerts)
  r = await http('GET', '/portal/classroom/calls?alert=contact_number', { user: tUser })
  ok(r.status === 200 && r.data.items.every(i => !i.alerts.includes('contact_number')), 'nor does the tutor\'s list', r.data)
  r = await http('GET', '/portal/classroom/calls?alert=contact_number', { user: admin })
  ok(r.status === 200 && r.data.items.length === 2, 'an admin can list the classes with a warning', r.data?.items?.length)
} catch (err) {
  fail++
  console.error('Smoke crashed:', err)
} finally {
  await mongoose.connection.dropDatabase().catch(() => {})
  await mongoose.disconnect()
  server.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
