// Smoke test for the video classroom (/api/portal/classroom, /api/classroom,
// /api/class-links/student/:token/classroom):
//
//   - the entitlement gate (CLASSROOM_FEATURES): unset = nothing exists; unpaid
//     features are absent from /config and /settings and their switches ignored
//   - rollout (pilot tutors), the join window, who may join (own tutor, own
//     student, monitors listening in hidden), the waiting room for link joiners
//   - LiveKit tokens: room, identity, rights (decoded and checked)
//   - the signed LiveKit webhook → attendance: started on tutor join, on time /
//     late, missed by the job when the student never joins, reopened as late
//     when they turn up; real minutes on the class when the room closes
//   - "student waiting, tutor not here" alert + the tutor's notification
//   - in-room calls authenticated by the LiveKit token: state, admit, chat with
//     hidden phone numbers, end
//   - the AI worker's ingest: secret, transcript lines (a re-sent batch is not
//     doubled), talk time, alerts with cool-down → monitors notified; events for
//     features the call doesn't have are dropped
//   - the monitor board, call list and class report
//
// Runs against a THROWAWAY database (hidaya_classroom_smoke) on the same
// cluster and drops it. The media server is stubbed — no LiveKit, Docker or
// running backend needed. Needs MONGODB_URI and JWT_SECRET only.
// Run: node scripts/smoke-classroom.mjs
import 'dotenv/config'
import crypto from 'crypto'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'

process.env.LIVEKIT_URL = 'wss://video.smoke.test'
process.env.LIVEKIT_API_KEY = 'APIsmoke'
process.env.LIVEKIT_API_SECRET = 'smoke-secret-that-is-long-enough-0123456789'
process.env.CLASSROOM_AI_SECRET = 'ai-smoke-secret'
process.env.CLASSROOM_FEATURES = ''

const { default: User } = await import('../models/User.js')
const { default: Role } = await import('../models/Role.js')
const { default: Student } = await import('../models/Student.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: ClassCall } = await import('../models/ClassCall.js')
const { default: ClassTranscriptLine } = await import('../models/ClassTranscriptLine.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { default: StudentClassLink } = await import('../models/StudentClassLink.js')
const { default: StudentLessonState } = await import('../models/StudentLessonState.js')
const { default: Notification } = await import('../models/Notification.js')
const { default: ClassSlot } = await import('../models/ClassSlot.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { default: portalClassroomRoutes } = await import('../routes/portalClassroomRoutes.js')
const { default: classroomRoutes } = await import('../routes/classroomRoutes.js')
const { default: publicClassLinkRoutes } = await import('../routes/publicClassLinkRoutes.js')
const { webhook } = await import('../controllers/classroomController.js')
const { setRoomServiceForTests } = await import('../services/livekit.js')
const { runClassroomJobs, minutesPresent, admittedIntervals, tagClassroomSessions } = await import('../services/classroom.js')
const { autoCompleteOverrunSessions } = await import('../controllers/portalScheduleController.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

// ── LiveKit stub ──
const lk = { rooms: new Map(), present: new Map(), calls: [], down: false }
setRoomServiceForTests({
  async createRoom(o) { lk.calls.push(['createRoom', o.name, o.maxParticipants]); lk.rooms.set(o.name, o.metadata); return { name: o.name } },
  async updateRoomMetadata(name, md) { lk.calls.push(['updateRoomMetadata', name]); lk.rooms.set(name, md); return {} },
  async updateParticipant(room, identity, opts) { lk.calls.push(['updateParticipant', room, identity, opts]); return {} },
  async removeParticipant(room, identity) { lk.calls.push(['removeParticipant', room, identity]) },
  async deleteRoom(room) { lk.calls.push(['deleteRoom', room]) },
  async listParticipants(room) {
    if (lk.down) throw new Error('connect ECONNREFUSED 10.0.0.1:443')
    return (lk.present.get(room) || []).map(identity => ({ identity }))
  },
  async sendData(room, data, kind, opts) { lk.calls.push(['sendData', room, JSON.parse(new TextDecoder().decode(data)), opts]) },
})
const lkCalls = (name) => lk.calls.filter(c => c[0] === name)

const SMOKE_DB = 'hidaya_classroom_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([ClassCall.init(), ClassTranscriptLine.init(), ClassroomSettings.init()])

const app = express()
app.post('/api/classroom/webhook', express.raw({ type: '*/*' }), webhook)
app.use(express.json())
app.use('/api/portal/classroom', portalClassroomRoutes)
app.use('/api/classroom', classroomRoutes)
app.use('/api/class-links', publicClassLinkRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`

const portalToken = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function http(method, path, { user, bearer, body, raw, headers = {} } = {}) {
  const h = { ...headers }
  if (user) h.Authorization = `Bearer ${portalToken(user)}`
  if (bearer) h.Authorization = `Bearer ${bearer}`
  if (body !== undefined && raw === undefined) h['Content-Type'] = 'application/json'
  const res = await fetch(base + path, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}
const claims = (token) => jwt.verify(token, process.env.LIVEKIT_API_SECRET)

// A LiveKit webhook, signed the way LiveKit signs it.
async function hook(event, room, identity, extra = {}) {
  const body = JSON.stringify({ event, room: { name: room }, participant: identity ? { identity, name: identity } : undefined, createdAt: String(Math.floor(Date.now() / 1000)), id: crypto.randomUUID(), ...extra })
  const sha = crypto.createHash('sha256').update(body).digest('base64')
  const auth = jwt.sign({ sha256: sha }, process.env.LIVEKIT_API_SECRET, { issuer: process.env.LIVEKIT_API_KEY, expiresIn: '5m' })
  const res = await fetch(`${base}/classroom/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/webhook+json', Authorization: auth }, body })
  await new Promise(r => setTimeout(r, 120)) // handled after the ack
  return res.status
}
const ai = (room, events, secret = process.env.CLASSROOM_AI_SECRET) =>
  http('POST', '/classroom/ai/events', { bearer: secret, body: { room, events } })

// A webhook stamped just after a class's start — so a slow run (setup against
// Atlas can take minutes) never turns an on-time join into a late one.
const atStart = (session, plusMin = 1) => ({ createdAt: String(Math.floor((Date.parse(`${new Date(session.date).toISOString().slice(0, 10)}T${session.scheduledStart}:00Z`) - 5 * 3600_000 + plusMin * 60_000) / 1000)) })

// PKT wall clock for "now + offset minutes"
function pktSlot(offsetMin, lengthMin = 30) {
  const start = new Date(Date.now() + offsetMin * 60_000 + 5 * 3600_000)
  const end = new Date(start.getTime() + lengthMin * 60_000)
  const hhmm = (d) => d.toISOString().slice(11, 16)
  return { date: new Date(`${start.toISOString().slice(0, 10)}T00:00:00.000Z`), scheduledStart: hhmm(start), scheduledEnd: hhmm(end) }
}

try {
  const roles = {}
  for (const key of ['super_admin', 'admin', 'qcm', 'coordinator', 'tutor', 'student']) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key] || [], system: true })
  }
  let n = 0
  const mkUser = (name, role, extra = {}) => User.create({ email: `u${++n}@smoke.test`, password: 'Smoke@12345', displayName: name, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('Ali Admin', 'admin')
  const qcm = await mkUser('Qamar QCM', 'qcm')
  const coord = await mkUser('Cora Coordinator', 'coordinator') // board, but no listening in
  const tUser = await mkUser('Sana Tutor', 'tutor')
  const t2User = await mkUser('Bilal Tutor', 'tutor')
  const tutor = await TutorProfile.create({ tutorId: 'T01', userId: tUser._id, name: 'Sana Tutor', meetLink: 'https://meet.google.com/abc-defg-hij' })
  const tutor2 = await TutorProfile.create({ tutorId: 'T02', userId: t2User._id, name: 'Bilal Tutor' })
  await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })
  await User.updateOne({ _id: t2User._id }, { linkedTutorId: tutor2._id })

  const mkStudent = (rollNo, name, extra = {}) => Student.create({ rollNo, name, status: 'active', ...extra })
  const ahmed = await mkStudent('HID501', 'Ahmed Khan')
  const sara = await mkStudent('HID502', 'Sara Malik')
  const omar = await mkStudent('HID503', 'Omar Ali')
  const zain = await mkStudent('HID504', 'Zain Raza')
  const hana = await mkStudent('HID505', 'Hana Iqbal')
  const away = await mkStudent('HID506', 'Away Student', { status: 'leave' })
  const rida = await mkStudent('HID507', 'Rida Shah')
  const sUser = await mkUser('Ahmed Khan', 'student', { linkedStudentId: ahmed._id })
  const s2User = await mkUser('Sara Malik', 'student', { linkedStudentId: sara._id })
  await StudentClassLink.create({ student: omar._id, studentName: omar.name, rollNo: 'HID503', token: 'hid503', url: 'https://meet.google.com/omar-link' })

  const mkSession = (student, offsetMin, t = tutor) => ClassSession.create({ studentId: student._id, tutorId: t._id, status: 'scheduled', ...pktSlot(offsetMin) })
  const sNow = await mkSession(ahmed, -2) // started 2 min ago
  const sLate = await mkSession(sara, -9) // started 9 min ago
  // Starts in 4 min: Omar comes early, so he waits (at class time students go straight in).
  const sLink = await mkSession(omar, 4)
  const sMissed = await mkSession(zain, -20)
  const sWaiting = await mkSession(hana, -7)
  const sFuture = await mkSession(ahmed, 120)
  const sOther = await mkSession(sara, -2, tutor2)
  const sAway = await mkSession(away, -2)
  const sLeaves = await mkSession(rida, -10)
  // Every student here already had their lesson setup (Dec 2026 gate) except Rida, checked below.
  for (const s of [ahmed, sara, omar, zain, hana, away]) await StudentLessonState.create({ studentId: s._id, plan: { setupAt: new Date() } })

  console.log('\nNot paid for: nothing exists')
  let r = await http('GET', '/portal/classroom/config', { user: tUser })
  ok(r.status === 200 && r.data.available === false && !('features' in r.data), 'config says unavailable and names no features', r.data)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(r.status === 404 && r.data.code === 'classroom_off', 'join → 404 classroom_off')
  r = await http('GET', '/portal/classroom/settings', { user: admin })
  ok(r.status === 404, 'settings → 404 even for an admin')
  r = await http('GET', '/class-links/student/hid503/classroom')
  ok(r.status === 200 && r.data.available === false, 'student page: no classroom')

  console.log('\nPaid for the core only (classroom, attendance, monitor)')
  process.env.CLASSROOM_FEATURES = 'classroom, attendance,monitor,bogus'
  r = await http('GET', '/portal/classroom/settings', { user: admin })
  ok(r.status === 200, 'admin can open settings')
  ok(r.data.catalog.map(f => f.key).join() === 'classroom,attendance,monitor', 'catalog lists only the paid features', r.data.catalog.map(f => f.key))
  ok(r.data.server.configured === true, 'server reported configured')
  r = await http('GET', '/portal/classroom/settings', { user: tUser })
  ok(r.status === 403, 'a tutor cannot open settings')
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { enabled: true, rollout: 'pilot', pilotTutorIds: [String(tutor._id), 'junk'], cryAlert: { sensitivity: 'high', enabled: false }, attendance: { lateAfterMinutes: 5, missedAfterMinutes: 15, tutorLateMinutes: 5 } } })
  ok(r.status === 200 && r.data.settings.enabled && r.data.settings.pilotTutorIds.join() === String(tutor._id), 'switched on with one pilot tutor (junk id dropped)', r.data?.settings)
  ok(r.data.settings.cryAlert.sensitivity === 'medium' && r.data.settings.cryAlert.enabled === true, 'an unpaid feature\'s switch is ignored')
  ok(Object.keys(r.data.features).sort().join() === 'attendance,classroom,monitor', 'effective features = the paid ones', r.data.features)
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { attendance: { lateAfterMinutes: 10, missedAfterMinutes: 8 } } })
  ok(r.status === 400, 'missed earlier than late is refused')

  r = await http('GET', '/portal/classroom/config', { user: tUser })
  ok(r.data.available && r.data.inRollout === true && r.data.features.attendance === true, 'pilot tutor: available, in rollout', r.data)
  ok(!('cry_alert' in r.data.features) && !('transcript' in r.data.features), 'unpaid features are absent, not false')
  r = await http('GET', '/portal/classroom/config', { user: t2User })
  ok(r.data.inRollout === false, 'other tutor: not in rollout')
  r = await http('GET', '/portal/classroom/config', { user: sUser })
  ok(r.data.available && !('pilotTutorIds' in r.data), 'student account never gets the pilot list')
  ok(r.data.rollout === 'pilot', 'student account is told the rollout mode (so "everyone" covers a substitute tutor)', r.data.rollout)
  await ClassSlot.create({ studentId: ahmed._id, tutorId: tutor._id, dayOfWeek: 1, startTime: '20:00' })
  await ClassSlot.create({ studentId: ahmed._id, tutorId: tutor2._id, dayOfWeek: 2, startTime: '20:00' })
  r = await http('GET', '/portal/classroom/config', { user: sUser })
  ok(JSON.stringify(r.data.classroomTutorIds) === JSON.stringify([String(tutor._id)]), 'student account learns only which of its own tutors teach in the classroom', r.data.classroomTutorIds)

  console.log('\nJoining')
  r = await http('POST', `/portal/classroom/sessions/${sOther._id}/join`, { user: t2User })
  ok(r.status === 409 && r.data.code === 'not_in_rollout', 'a tutor outside the pilot keeps their usual link')
  r = await http('POST', `/portal/classroom/sessions/${sFuture._id}/join`, { user: tUser })
  ok(r.status === 409 && r.data.code === 'not_open_yet' && r.data.opensAt, 'a class two hours away is not open yet')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: t2User })
  ok(r.status === 403 && r.data.code === 'not_yours', 'another tutor cannot join this class')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: s2User })
  ok(r.status === 403, 'another student cannot join this class')
  r = await http('POST', `/portal/classroom/sessions/${sAway._id}/join`, { user: tUser })
  ok(r.status === 200, 'tutor can open a class for a student on leave (the student cannot)')
  r = await http('POST', '/portal/classroom/sessions/not-a-class/join', { user: tUser })
  ok(r.status === 400 && r.data.code === 'bad_id', 'a malformed class id → 400, not a server error', r)

  const tJoin = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(tJoin.status === 200 && tJoin.data.url === 'wss://video.smoke.test', 'tutor joins: server url returned', tJoin.data)
  let c = claims(tJoin.data.token)
  ok(c.sub === `tutor:${tutor._id}` && c.video.room === `cls_${sNow._id}` && c.video.canPublish && c.video.canSubscribe && !c.video.hidden, 'tutor token: identity, room, full rights', c)
  ok(tJoin.data.session.studentFirstName === 'Ahmed' && tJoin.data.video.height === 360 && tJoin.data.fallbackUrl.includes('meet.google'), 'session info, Data saver video (default), Meet fallback')
  ok(tJoin.data.features.aiMonitoring === false && tJoin.data.features.chat === true, 'no AI on this call; chat on')
  ok(tJoin.data.lessonSession?._id === String(sNow._id) && tJoin.data.lessonSession.studentId.name === 'Ahmed Khan', 'tutor gets what the lesson-log form needs')
  ok(lkCalls('createRoom').some(x => x[1] === `cls_${sNow._id}`), 'room created on the media server')
  // 25 Dec 2026: at 8, Wall tabs and listeners filled rooms and a tutor was refused.
  ok(lkCalls('createRoom').filter(x => x[1] === `cls_${sNow._id}`).every(x => x[2] >= 30), 'room made with room for the Wall and listeners (cap ≥ 30, was 8)')
  const md = JSON.parse(lk.rooms.get(`cls_${sNow._id}`))
  ok(md.ai === null && md.tutor === `tutor:${tutor._id}` && md.names[`student:${ahmed._id}`] === 'Ahmed', 'room metadata: no AI, roles and names', md)

  const sJoin = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: sUser })
  c = claims(sJoin.data.token)
  ok(sJoin.status === 200 && c.sub === `student:${ahmed._id}` && c.video.canPublish && !sJoin.data.lobby, 'student account joins straight in (waiting room is for links)')
  ok(!sJoin.data.lessonSession, 'the student gets no lesson-log fields')

  const lJoin = await http('POST', '/class-links/student/HID503/classroom/join')
  c = lJoin.data?.token ? claims(lJoin.data.token) : {}
  ok(lJoin.status === 200 && lJoin.data.lobby === true && c.video?.canPublish === false && c.video?.canSubscribe === false, 'link joiner (hand-typed HID503) waits in the waiting room', lJoin.data)
  ok(lJoin.data.fallbackUrl === 'https://meet.google.com/omar-link', 'link joiner\'s fallback is their own page link')
  r = await http('GET', '/class-links/student/hid503/classroom')
  ok(r.data.available && r.data.open && r.data.sessionId === String(sLink._id), 'student page sees the class now')
  // 12 Dec 2026: an OLD cached copy of the page forwards to `url`, so the API points it at the classroom page.
  r = await http('GET', '/class-links/student/hid503')
  ok(/\/my-class\/hid503\/class$/.test(r.data.url || ''), "the page's own url points at the classroom page while the class is in it (old cached pages follow it)", r.data.url)

  const obs = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: qcm, body: { mode: 'listen' } })
  c = claims(obs.data.token)
  ok(obs.status === 200 && c.video.hidden === true && c.video.canPublish === false && c.sub === `obs:${qcm._id}`, 'QCM listens in hidden, cannot publish', c.video)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: admin, body: { mode: 'visible' } })
  ok(r.status === 200 && claims(r.data.token).video.canPublish === true && !claims(r.data.token).video.hidden, 'admin can join visibly')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: coord, body: { mode: 'listen' } })
  ok(r.status === 403 && r.data.code === 'no_listen', 'a coordinator (board only, no classroom.listen) cannot listen in')
  r = await http('GET', '/portal/classroom/config', { user: coord })
  ok(r.data.canMonitor === true && r.data.canListen === false, 'config: coordinator monitors but cannot listen')
  r = await http('GET', '/portal/classroom/config', { user: qcm })
  ok(r.data.canListen === true, 'config: QCM can listen in')
  ok(JSON.parse(claims(obs.data.token).metadata).hidden === true, 'the listener\'s token is marked hidden')

  console.log('\nWebhook → attendance')
  const room = `cls_${sNow._id}`
  ok(await hook('participant_joined', room, `tutor:${tutor._id}`, atStart(sNow)) === 200, 'signed webhook accepted')
  let sess = await ClassSession.findById(sNow._id).lean()
  ok(sess.status === 'started' && sess.tutorStartedAt, 'tutor in → class started')
  ok(await hook('participant_joined', room, `student:${ahmed._id}`, atStart(sNow, 2)) === 200, 'student joined')
  sess = await ClassSession.findById(sNow._id).lean()
  ok(sess.attendance === 'on_time' && sess.actualStudentJoinTime, 'joined within 5 min → on time', sess.attendance)
  await hook('participant_joined', room, `obs:${qcm._id}`)
  await ClassCall.updateOne({ roomName: room }, { $set: { 'participants.$[p].intervals.$[].joinedAt': new Date(Date.now() - 60_000) } }, { arrayFilters: [{ 'p.kind': 'observer' }] })
  const bad = await fetch(`${base}/classroom/webhook`, { method: 'POST', headers: { Authorization: 'nope' }, body: '{"event":"participant_joined"}' })
  ok(bad.status === 401, 'unsigned webhook refused')
  {
    const before = await ClassCall.findOne({ roomName: room }).lean()
    ok(await hook('participant_joined', room, `wall:${qcm._id}:ab12cd34`) === 200, 'a Class Wall join webhook is accepted')
    await hook('participant_left', room, `wall:${qcm._id}:ab12cd34`)
    const after = await ClassCall.findOne({ roomName: room }).lean()
    ok(after.participants.length === before.participants.length && !after.participants.some(p => p.identity.startsWith('wall:')), 'Wall joins and leaves change nothing on the call')
  }

  const lateTutor = await http('POST', `/portal/classroom/sessions/${sLate._id}/join`, { user: tUser })
  await hook('participant_joined', lateTutor.data.room, `tutor:${tutor._id}`)
  await hook('participant_joined', lateTutor.data.room, `student:${sara._id}`)
  sess = await ClassSession.findById(sLate._id).lean()
  ok(sess.attendance === 'late', 'joined 9 min after the start → late', sess.attendance)

  console.log('\nIn the room (LiveKit token as the key)')
  const linkRoom = lJoin.data.room
  await http('POST', `/portal/classroom/sessions/${sLink._id}/join`, { user: tUser }).then(async (t) => {
    await hook('participant_joined', linkRoom, `tutor:${tutor._id}`)
    await hook('participant_joined', linkRoom, `student:${omar._id}`)
    r = await http('GET', '/classroom/room/state', { bearer: t.data.token })
    ok(r.status === 200 && r.data.waiting.length === 1 && r.data.waiting[0].identity === `student:${omar._id}`, 'tutor sees Omar waiting', r.data)
    r = await http('GET', '/classroom/room/state', { bearer: lJoin.data.token })
    ok(r.status === 200 && r.data.waiting.length === 0, 'the student does not see the waiting list')
    r = await http('GET', '/portal/classroom/live', { user: qcm })
    ok(r.data.rows.find(x => x.sessionId === String(sLink._id))?.state === 'waiting_admit', 'board: student in the waiting room with the tutor there → waiting_admit, not live')
    ok(r.data.rows.find(x => x.sessionId === String(sLink._id))?.tutor?.code === 'T01', 'board: the tutor carries their number (T01) for the Wall', r.data.rows[0]?.tutor)
    r = await http('POST', '/classroom/room/chat', { bearer: lJoin.data.token, body: { text: 'hello?' } })
    ok(r.status === 403 && r.data.code === 'waiting', 'a student still in the waiting room cannot post in the class chat', r)
    r = await http('POST', '/classroom/room/admit', { bearer: lJoin.data.token, body: { identity: `student:${omar._id}` } })
    ok(r.status === 403, 'a student cannot admit')
    r = await http('POST', '/classroom/room/admit', { bearer: t.data.token, body: { identity: `student:${omar._id}` } })
    const up = lkCalls('updateParticipant').at(-1)
    ok(r.status === 200 && up && up[2] === `student:${omar._id}` && up[3].permission.canPublish === true, 'tutor admits → rights granted on the media server', up)
    r = await http('GET', '/classroom/room/state', { bearer: t.data.token })
    ok(r.data.waiting.length === 0, 'nobody waiting now')
    const om = (await ClassCall.findOne({ roomName: linkRoom }).lean()).participants.find(p => p.identity === `student:${omar._id}`)
    ok(om.intervals[0].waiting === true && om.intervals[0].admittedAt, 'the waiting-room visit records when they were let in', om.intervals)
    r = await http('POST', '/classroom/room/chat', { bearer: lJoin.data.token, body: { text: 'my number is 0300 1234567 call me' } })
    ok(r.status === 200 && !r.data.text.includes('1234567') && r.data.masked === true, 'chat: a phone number is hidden on the way', r.data)
    const sent = lkCalls('sendData').at(-1)
    ok(sent && sent[2].type === 'chat' && sent[3].topic === 'chat', 'chat relayed to the room')
    r = await http('GET', '/classroom/room/state', { bearer: t.data.token })
    ok(r.data.chat.length === 1 && r.data.chat[0].kind === 'student', 'chat history kept on the call')
    r = await http('POST', '/classroom/room/chat', { bearer: obs.data.token, body: { text: 'hello' } })
    ok(r.status === 403 && r.data.code === 'listening', 'a hidden listener cannot post in the chat (it would give them away)')
    r = await http('GET', '/classroom/room/state', { bearer: obs.data.token })
    ok(r.status === 200 && Array.isArray(r.data.chat), 'a hidden listener can still read the chat')
    r = await http('GET', '/classroom/room/state', { bearer: 'forged.token.here' })
    ok(r.status === 401, 'a forged token is refused')

    // Device reports: the page says why there is no microphone, or no student.
    const sentBefore = lkCalls('sendData').length
    r = await http('POST', '/classroom/room/device', { bearer: lJoin.data.token, body: {
      device: 'iPhone · Safari 18',
      events: [
        { event: 'joined', at: new Date().toISOString(), detail: 'mic on, camera on' },
        { event: 'mic_failed', at: new Date().toISOString(), detail: `NotAllowedError: ${'x'.repeat(400)}` },
        { event: 'hack', detail: 'not an event' },
        { event: 'hidden', at: new Date(Date.now() + 5 * 864e5).toISOString() },
      ],
    } })
    ok(r.status === 200 && r.data.saved === 3, 'device report: known events saved, unknown ones dropped', r.data)
    let log = (await ClassCall.findOne({ roomName: linkRoom }).lean()).deviceLog
    ok(log.length === 3 && log.every(d => d.identity === `student:${omar._id}` && d.kind === 'student' && d.device === 'iPhone · Safari 18'), 'device report: stored with who sent it and the device', log)
    ok(log[1].detail.length === 200 && Math.abs(new Date(log[2].at) - Date.now()) < 60_000, 'device report: detail clipped, a clock days off is replaced by ours')
    const relay = lkCalls('sendData').slice(sentBefore)
    ok(relay.length === 1 && relay[0][2].type === 'device' && relay[0][2].event === 'hidden' && relay[0][3].topic === 'device'
      && relay[0][3].destinationIdentities.length === 1 && relay[0][3].destinationIdentities[0] === `tutor:${tutor._id}`, 'device report: the latest problem goes to the tutor only', relay)
    r = await http('POST', '/classroom/room/device', { bearer: lJoin.data.token, body: { events: [{ event: 'dropped', detail: 'SIGNAL_CLOSE' }, { event: 'rejoined' }] } })
    ok(r.status === 200 && lkCalls('sendData').length === sentBefore + 1, 'device report: a drop and rejoin are logged, not relayed (the tutor sees those happen)')
    r = await http('POST', '/classroom/room/device', { bearer: t.data.token, body: { events: [{ event: 'mic_failed' }] } })
    ok(r.status === 200 && lkCalls('sendData').length === sentBefore + 1, 'device report: the tutor\'s own problems are logged, not relayed')
    r = await http('POST', '/classroom/room/device', { bearer: lJoin.data.token, body: { events: Array.from({ length: 50 }, () => ({ event: 'visible' })) } })
    ok(r.data.saved === 30, 'device report: at most 30 events a call', r.data)
    r = await http('POST', '/classroom/room/device', { bearer: 'forged.token.here', body: { events: [{ event: 'joined' }] } })
    ok(r.status === 401, 'device report: a forged token is refused')
    r = await http('POST', '/classroom/room/device', { bearer: obs.data.token, body: { device: 'Windows · Chrome 158', events: [{ event: 'joined' }] } })
    const nowCall = await ClassCall.findOne({ roomName: room }).lean()
    r = await http('GET', `/portal/classroom/calls/${nowCall._id}`, { user: qcm })
    ok(r.status === 200 && r.data.devices.some(d => d.kind === 'observer' && d.device === 'Windows · Chrome 158'), 'report: a monitor sees every device report')
    r = await http('GET', `/portal/classroom/calls/${nowCall._id}`, { user: tUser })
    ok(r.status === 200 && Array.isArray(r.data.devices) && !r.data.devices.some(d => d.kind === 'observer'), 'report: the tutor never sees a supervisor\'s')
  })

  console.log('\nJob: missed, reopened as late, waiting alert')
  const missedJoin = await http('POST', `/portal/classroom/sessions/${sMissed._id}/join`, { user: tUser })
  await hook('participant_joined', missedJoin.data.room, `tutor:${tutor._id}`)
  lk.present.set(missedJoin.data.room, [`tutor:${tutor._id}`])
  const waitJoin = await http('POST', `/portal/classroom/sessions/${sWaiting._id}/join`, { user: sUser }).catch(() => null)
  ok(waitJoin.status === 403, '(Ahmed\'s account cannot join Hana\'s class)')
  const hanaUser = await mkUser('Hana Iqbal', 'student', { linkedStudentId: hana._id })
  const hJoin = await http('POST', `/portal/classroom/sessions/${sWaiting._id}/join`, { user: hanaUser })
  await hook('participant_joined', hJoin.data.room, `student:${hana._id}`)
  lk.present.set(hJoin.data.room, [`student:${hana._id}`])
  for (const rm of [`cls_${sNow._id}`, lateTutor.data.room, linkRoom]) lk.present.set(rm, [`tutor:${tutor._id}`])
  lk.present.set(`cls_${sNow._id}`, [`tutor:${tutor._id}`, `student:${ahmed._id}`])
  lk.present.set(lateTutor.data.room, [`tutor:${tutor._id}`, `student:${sara._id}`])
  lk.present.set(linkRoom, [`tutor:${tutor._id}`, `student:${omar._id}`])

  const zUser = await mkUser('Zain Raza', 'student', { linkedStudentId: zain._id })
  await Student.updateOne({ _id: zain._id }, { $set: { userId: zUser._id } })
  await runClassroomJobs()
  sess = await ClassSession.findById(sMissed._id).lean()
  ok(sess.status === 'missed' && sess.attendance === 'no_show', 'student never joined by 15 min → missed', sess)
  ok(await Notification.countDocuments({ userId: zUser._id, type: 'session_missed' }) === 0, 'the student is not told "you missed it" while the class is still open to them')
  r = await http('GET', '/portal/classroom/mine', { user: zUser })
  ok(r.data.sessions?.[0]?.sessionId === String(sMissed._id), "a classroom-missed class is still on the student account's own list (rejoinable)", r.data)
  let call = await ClassCall.findOne({ sessionId: sMissed._id }).lean()
  ok(call.attendance.outcome === 'missed' && call.alerts.some(a => a.kind === 'student_absent'), 'call records the outcome and an alert')
  ok(await Notification.countDocuments({ userId: tUser._id, type: 'session_missed' }) === 1, 'tutor notified of the missed class')
  ok(lkCalls('sendData').some(x => x[1] === missedJoin.data.room && x[2].outcome === 'missed'), 'the room is told (tutor sees "marked missed")')
  ok(await Notification.countDocuments({ type: 'classroom_alert', 'payload.kind': 'student_absent' }) === 0, 'monitors get NO pop-up for a student who did not come (client, 12 Dec): it stays on the board only')

  call = await ClassCall.findOne({ sessionId: sWaiting._id }).lean()
  ok(call.alerts.some(a => a.kind === 'tutor_late') && call.attendance.tutorLateAlertedAt, 'Hana waiting, tutor absent 7 min → tutor_late alert')
  ok(await Notification.countDocuments({ type: 'classroom_alert', 'payload.kind': 'tutor_late', userId: qcm._id }) === 1, 'student waiting for the tutor still pops up for the monitors')
  ok(await Notification.countDocuments({ userId: tUser._id, type: 'classroom_waiting' }) === 1, 'tutor told their student is waiting')
  await runClassroomJobs()
  ok(await Notification.countDocuments({ userId: tUser._id, type: 'classroom_waiting' }) === 1, 'the waiting alert is sent once')

  ok(sess.missedBy === 'classroom', 'the session records that the classroom marked it missed')
  await StudentClassLink.create({ student: zain._id, studentName: zain.name, rollNo: 'HID504', token: 'hid504', url: 'https://meet.google.com/zain-link' })
  r = await http('GET', '/class-links/student/hid504/classroom')
  ok(r.data.available && r.data.sessionId === String(sMissed._id) && r.data.open, 'a late student link page still offers the classroom-missed class (not the Meet link)', r.data)
  r = await http('POST', '/class-links/student/hid504/classroom/join')
  ok(r.status === 200 && r.data.room === missedJoin.data.room, 'and they can join it')
  await hook('participant_joined', missedJoin.data.room, `student:${zain._id}`)
  sess = await ClassSession.findById(sMissed._id).lean()
  ok(sess.status === 'started' && sess.attendance === 'late' && !sess.notes && !sess.missedBy, 'Zain turns up after all → back to started, late', sess)
  call = await ClassCall.findOne({ sessionId: sMissed._id }).lean()
  ok(call.alerts.find(a => a.kind === 'student_absent')?.resolvedAt, '…and "student did not join" is resolved on the board')

  // A rollout-only student with no class on right now is kept off the old Meet link.
  await ClassSlot.create({ studentId: zain._id, tutorId: tutor._id, dayOfWeek: 3, startTime: '21:00' })
  await ClassSession.updateOne({ _id: sMissed._id }, { $set: { status: 'completed' } })
  r = await http('GET', '/class-links/student/hid504/classroom')
  ok(r.data.available === true && r.data.sessionId === null, 'no class now, all classes in the classroom → page stays in the classroom', r.data)
  await StudentClassLink.create({ student: sara._id, studentName: sara.name, rollNo: 'HID502', token: 'hid502', url: 'https://meet.google.com/sara-link' })
  await ClassSlot.create({ studentId: sara._id, tutorId: tutor2._id, dayOfWeek: 3, startTime: '21:00' })
  await ClassSession.updateOne({ _id: sLate._id }, { $set: { status: 'completed' } })
  r = await http('GET', '/class-links/student/hid502/classroom')
  ok(r.data.available === false, 'a student with a Meet tutor too keeps the usual link when no classroom class is on', r.data)
  r = await http('GET', '/class-links/student/hid502')
  ok(r.data.url === 'https://meet.google.com/sara-link', '…and the page still gets the Meet link', r.data.url)
  await ClassSession.updateOne({ _id: sLate._id }, { $set: { status: 'started' } })
  await ClassSession.updateOne({ _id: sMissed._id }, { $set: { status: 'started' } })

  // Student came, then left early while the tutor stays → student_left (once), cleared when they return.
  // First class with a student who was never set up: the tutor does the lesson setup first.
  const noSetup = await http('POST', `/portal/classroom/sessions/${sLeaves._id}/join`, { user: tUser })
  ok(noSetup.status === 409 && noSetup.data.code === 'setup_required' && noSetup.data.studentId === String(rida._id), 'the tutor cannot start a first class before the lesson setup', noSetup.data)
  await StudentLessonState.create({ studentId: rida._id, plan: { setupAt: new Date() } })
  const lvJoin = await http('POST', `/portal/classroom/sessions/${sLeaves._id}/join`, { user: tUser })
  await hook('participant_joined', lvJoin.data.room, `tutor:${tutor._id}`)
  await hook('participant_joined', lvJoin.data.room, `student:${rida._id}`)
  await hook('participant_left', lvJoin.data.room, `student:${rida._id}`)
  await ClassCall.updateOne({ roomName: lvJoin.data.room }, { $set: { 'participants.$[p].intervals.$[].leftAt': new Date(Date.now() - 4 * 60_000) } }, { arrayFilters: [{ 'p.kind': 'student' }] })
  lk.present.set(lvJoin.data.room, [`tutor:${tutor._id}`])
  await runClassroomJobs()
  await runClassroomJobs()
  call = await ClassCall.findOne({ roomName: lvJoin.data.room }).lean()
  ok(call.alerts.filter(a => a.kind === 'student_left').length === 1, 'student gone 4 min, 16 min before the end → one student_left alert', call.alerts.map(a => a.kind))
  await hook('participant_joined', lvJoin.data.room, `student:${rida._id}`)
  lk.present.set(lvJoin.data.room, [`tutor:${tutor._id}`, `student:${rida._id}`])
  call = await ClassCall.findOne({ roomName: lvJoin.data.room }).lean()
  ok(call.alerts.find(a => a.kind === 'student_left')?.resolvedAt, 'they came back → the alert is resolved')

  // The overrun job never closes a class that is still on in the classroom, and
  // counts from the scheduled start when the tutor came in early.
  const overLive = await ClassSession.create({ studentId: rida._id, tutorId: tutor2._id, status: 'started', tutorStartedAt: new Date(Date.now() - 60 * 60_000), ...pktSlot(-60) })
  await ClassCall.create({ sessionId: overLive._id, studentId: rida._id, tutorId: tutor2._id, roomName: `cls_${overLive._id}`, status: 'live' })
  const overEarly = await ClassSession.create({ studentId: rida._id, tutorId: tutor2._id, status: 'started', tutorStartedAt: new Date(Date.now() - 53 * 60_000), ...pktSlot(-48) })
  const overDone = await ClassSession.create({ studentId: rida._id, tutorId: tutor2._id, status: 'started', tutorStartedAt: new Date(Date.now() - 60 * 60_000), ...pktSlot(-60) })
  await autoCompleteOverrunSessions()
  const st = async (x) => (await ClassSession.findById(x._id).lean()).status
  ok(await st(overLive) === 'started', 'overrun job: a class live in the classroom is left alone')
  ok(await st(overEarly) === 'started', 'overrun job: started 5 min early, 48 min after the start → not yet')
  ok(await st(overDone) === 'completed', 'overrun job: a plain over-running class is still closed')

  // The media server unreachable: the job must not read that as "everyone left".
  await ClassCall.updateOne({ roomName: lateTutor.data.room }, { $set: { 'participants.$[].intervals.$[].joinedAt': new Date(Date.now() - 6 * 60_000) } })
  lk.down = true
  await runClassroomJobs()
  lk.down = false
  call = await ClassCall.findOne({ roomName: lateTutor.data.room }).lean()
  ok(call.participants.filter(p => ['tutor', 'student'].includes(p.kind)).every(p => p.intervals.some(i => !i.leftAt)), 'media server down → nobody is marked as having left')

  console.log('\nQC class wall')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/wall`, { user: admin })
  const wc = r.status === 200 ? claims(r.data.token) : {}
  ok(r.status === 200 && r.data.identity.startsWith(`wall:${admin._id}:`) && r.data.room === room, 'wall: a listener with classroom.listen gets a wall connection', r.data)
  ok(wc.video?.hidden === true && wc.video?.canPublish === false && wc.video?.canPublishData === false && wc.video?.canSubscribe === true, 'wall token: hidden, listen only, no data', wc.video)
  await hook('participant_joined', room, `wall:${admin._id}`)
  call = await ClassCall.findOne({ roomName: room }).lean()
  ok(!call.participants.some(p => p.identity.startsWith('wall:')), 'a wall connection is not recorded on the call, so it is never seen or QC time')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/wall`, { user: coord })
  ok(r.status === 403, 'wall: a board-only coordinator is refused')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/wall`, { user: tUser })
  ok(r.status === 403, 'wall: a tutor is refused')
  r = await http('POST', `/portal/classroom/sessions/${sOther._id}/wall`, { user: admin })
  ok(r.status === 409 && r.data.code === 'not_live', 'wall: a class with no live call is refused', r.data)
  await hook('participant_left', room, `wall:${admin._id}`)

  console.log('\nThe room closes')
  await hook('participant_left', room, `student:${ahmed._id}`)
  await hook('room_finished', room)
  call = await ClassCall.findOne({ roomName: room }).lean()
  ok(call.status === 'ended' && call.participants.every(p => p.intervals.every(i => i.leftAt)), 'call ended, every interval closed')
  ok(typeof call.attendance.studentMinutes === 'number', 'minutes worked out')
  ok(minutesPresent([{ joinedAt: new Date(0), leftAt: new Date(10 * 60_000) }, { joinedAt: new Date(5 * 60_000), leftAt: new Date(20 * 60_000) }, { joinedAt: new Date(30 * 60_000), leftAt: new Date(35 * 60_000) }]) === 25, 'overlapping intervals merge (0-20 + 30-35 = 25 min)')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: sUser })
  ok(r.status === 200, 'a room that emptied inside the class window can be rejoined')

  console.log('\nQC board (B2)')
  await TutorProfile.updateOne({ _id: tutor._id }, { $set: { qcUserIds: [qcm._id] } })
  r = await http('GET', '/portal/classroom/live', { user: qcm })
  const qRow = (sid) => r.data.rows.find(x => x.sessionId === String(sid._id))
  ok(r.data.rows.every(x => x.assignedToMe === true), 'QCM assigned to the tutor → every row is "assigned to me"')
  ok(qRow(sNow).seen?.by?.includes('Qamar QCM'), 'a listener in the class for a minute → seen, with their name', qRow(sNow).seen)
  ok(!qRow(sLate).seen, 'a class nobody listened to is not seen')
  ok(qRow(sWaiting).studentWaitingSince && !qRow(sNow).studentWaitingSince, 'student in, tutor not → waiting since; both in → none')
  ok(qRow(sNow).tutorOutcome === 'on_time' && qRow(sLate).tutorOutcome === 'late', 'tutor punctuality from their first join', [qRow(sNow).tutorOutcome, qRow(sLate).tutorOutcome])
  ok(r.data.monitor?.sirenAfterMinutes === 0, 'board carries the siren setting')
  r = await http('GET', '/portal/classroom/live', { user: admin })
  ok(r.data.rows.every(x => x.assignedToMe === false), 'not assigned → nothing is "assigned to me" for the admin')
  r = await http('GET', '/portal/classroom/qc-members', { user: admin })
  ok(r.status === 200 && r.data.some(u => u.id === String(qcm._id)) && !r.data.some(u => u.id === String(tUser._id)), 'QC members = people who monitor classes', r.data)
  r = await http('GET', '/portal/classroom/qc-members', { user: tUser })
  ok(r.status === 403, 'a tutor cannot list QC members')
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { monitor: { idleMinutes: 7, sirenAfterMinutes: 2 } } })
  ok(r.status === 200 && r.data.settings.monitor.idleMinutes === 7 && r.data.settings.monitor.sirenAfterMinutes === 2, 'idle and siren minutes saved', r.data?.settings?.monitor)
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { monitor: { idleMinutes: 99 } } })
  ok(r.data.settings.monitor.idleMinutes === 30, 'idle minutes capped at 30')

  console.log('\nMonitor board, calls, report')
  r = await http('GET', '/portal/classroom/live', { user: tUser })
  ok(r.status === 403, 'tutor has no board')
  r = await http('GET', '/portal/classroom/live', { user: qcm })
  ok(r.status === 200 && r.data.rows.length === 8, 'QCM sees the pilot tutor\'s 8 classes this shift', r.data?.rows?.map(x => [x.student.name, x.state]))
  const board = r.data
  const rowOf = (sid) => board.rows.find(x => x.sessionId === String(sid._id || sid)) || { alerts: [] }
  ok(rowOf(sWaiting).state === 'waiting' && rowOf(sWaiting).alerts.some(a => a.kind === 'tutor_late'), 'Hana\'s class: waiting, with its alert')
  ok(rowOf(sFuture).state === 'upcoming', 'future class: upcoming')
  ok(!board.rows.some(x => x.sessionId === String(sOther._id)), 'non-pilot tutor\'s class is not on the board')
  r = await http('GET', '/portal/classroom/calls', { user: qcm })
  ok(r.status === 200 && r.data.total >= 5, 'call history listed', r.data?.total)
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: qcm })
  ok(r.status === 200 && r.data.transcript === null && r.data.summary === null && r.data.talk === null, 'report: no AI sections on a call without AI')
  ok(r.data.participants.some(p => p.hidden), 'monitors see who listened in')
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: tUser })
  ok(r.status === 200 && !r.data.participants.some(p => p.hidden), 'the tutor sees their own report, without the hidden observers')
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: t2User })
  ok(r.status === 403, 'another tutor cannot see it')

  console.log('\nThe AI pack')
  process.env.CLASSROOM_FEATURES = 'all'
  await http('PUT', '/portal/classroom/settings', { user: admin, body: { cryAlert: { sensitivity: 'high' }, silenceAlert: { minutes: 4 }, transcript: { liveCaptions: true } } })
  r = await http('GET', '/portal/classroom/settings', { user: admin })
  ok(r.data.catalog.length === 10 && r.data.settings.cryAlert.sensitivity === 'high', 'all ten features listed (recording too); switch now saved')
  // A call created before the AI was paid for keeps its snapshot.
  r = await ai(room, [{ type: 'transcript', chunkId: 'x1', identity: `tutor:${tutor._id}`, text: 'hello', at: Date.now() }])
  ok(r.status === 200 && r.data.lines === 0, 'an older call without transcript ignores transcript events')

  const aiSession = await mkSession(ahmed, -3)
  const aj = await http('POST', `/portal/classroom/sessions/${aiSession._id}/join`, { user: tUser })
  ok(aj.data.features.aiMonitoring === true && aj.data.features.captions === true, 'new call: AI badge and captions on')
  const amd = JSON.parse(lk.rooms.get(aj.data.room))
  ok(amd.ai.transcript && amd.ai.talk && amd.ai.silence.minutes === 4 && amd.ai.cry.threshold === 0.3, 'worker instructions in the room metadata', amd.ai)
  await hook('participant_joined', aj.data.room, `tutor:${tutor._id}`)
  await hook('participant_joined', aj.data.room, `student:${ahmed._id}`)

  r = await ai(aj.data.room, [], 'wrong')
  ok(r.status === 401, 'worker with the wrong secret refused')
  const now = Date.now()
  const batch = [
    { type: 'transcript', chunkId: 'c1', identity: `tutor:${tutor._id}`, text: 'Assalamu alaikum Ahmed, open Qaida page five.', at: now - 60_000, durationMs: 4000, lang: 'en' },
    { type: 'transcript', chunkId: 'c2', identity: `student:${ahmed._id}`, text: 'Walaikum assalam.', at: now - 50_000, durationMs: 1500 },
    { type: 'talk', tutorSec: 40, studentSec: 15, overlapSec: 2, longestSilenceSec: 30 },
    { type: 'alert', kind: 'crying', identity: `student:${ahmed._id}`, score: 0.71, at: now },
  ]
  r = await ai(aj.data.room, batch)
  ok(r.status === 200 && r.data.lines === 2, 'two transcript lines stored', r.data)
  r = await ai(aj.data.room, batch.slice(0, 2))
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.transcriptLines === 2 && await ClassTranscriptLine.countDocuments({ callId: call._id }) === 2, 'a re-sent batch is not doubled')
  ok(call.talk.tutorSec === 40 && call.talk.longestSilenceSec === 30, 'talk time recorded', call.talk)
  ok(call.alerts.filter(a => a.kind === 'crying').length === 1, 'crying alert recorded')
  const cryNotes = await Notification.countDocuments({ type: 'classroom_alert', 'payload.kind': 'crying' })
  ok(cryNotes === 3, 'every monitor (admin, QCM, coordinator) notified, nobody else', cryNotes)
  await ai(aj.data.room, [{ type: 'alert', kind: 'crying', identity: `student:${ahmed._id}`, score: 0.8, at: now + 30_000 }])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.alerts.filter(a => a.kind === 'crying').length === 1, 'a second cry within 3 min is folded into the first')
  await ai(aj.data.room, [{ type: 'alert', kind: 'teacher_silent', identity: `tutor:${tutor._id}`, durationSec: 250, at: now }])
  await ai(aj.data.room, [{ type: 'alert', kind: 'teacher_silent', identity: `tutor:${tutor._id}`, durationSec: 300, at: now + 60_000 }])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.alerts.filter(a => a.kind === 'teacher_silent').length === 1, 'an ongoing silence is one alert')
  r = await http('GET', '/portal/classroom/live', { user: admin })
  ok(r.data.rows.find(x => x.sessionId === String(aiSession._id))?.silent === true, 'board: "teacher silent" while the alert is open')
  await ai(aj.data.room, [{ type: 'alert_resolved', kind: 'teacher_silent', at: now + 120_000 }])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.alerts.find(a => a.kind === 'teacher_silent').resolvedAt, 'tutor spoke again → resolved')
  ok(call.aiSeenAt, 'worker activity stamped (board shows AI on)')

  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: admin })
  ok(r.data.transcript.length === 2 && r.data.transcript[0].kind === 'tutor' && r.data.talk.tutorSec === 40, 'report: transcript and talk time', r.data.transcript)
  const alert = r.data.alerts.find(a => a.kind === 'crying')
  r = await http('POST', `/portal/classroom/calls/${call._id}/alerts/${alert.id}/ack`, { user: admin })
  ok(r.status === 200, 'alert acknowledged')
  r = await http('GET', '/portal/classroom/live', { user: admin })
  ok(!r.data.rows.find(x => x.sessionId === String(aiSession._id)).alerts.some(a => a.kind === 'crying'), 'acknowledged alerts leave the board')
  ok(r.data.rows.find(x => x.sessionId === String(aiSession._id)).silent === false, 'board: not silent once the tutor spoke again')
  r = await http('GET', '/portal/classroom/live', { user: qcm })
  ok(r.data.rows.find(x => x.sessionId === String(aiSession._id)).alerts.some(a => a.kind === 'crying'), "…but only from the admin's board: the QCM still sees it")
  await http('POST', `/portal/classroom/calls/${call._id}/alerts/${alert.id}/ack`, { user: qcm })
  await http('POST', `/portal/classroom/calls/${call._id}/alerts/${alert.id}/ack`, { user: qcm })
  r = await http('GET', '/portal/classroom/live', { user: qcm })
  ok(!r.data.rows.find(x => x.sessionId === String(aiSession._id)).alerts.some(a => a.kind === 'crying'), 'the QCM says Seen → gone from their board too')
  let acked = (await ClassCall.findById(call._id).lean()).alerts.find(a => String(a._id) === alert.id)
  ok(acked.acks.length === 2 && String(acked.ackBy) === String(admin._id), 'two acknowledgements, one each (a double click adds none); the first is kept in ackBy', acked.acks)

  let qListen = await http('POST', `/portal/classroom/sessions/${aiSession._id}/join`, { user: qcm, body: { mode: 'listen' } })
  ok(qListen.data.monitor?.idleMinutes === 30, 'a listener is told the idle limit')
  ok(!aj.data.monitor, 'the tutor is not')
  await hook('participant_joined', aj.data.room, `obs:${qcm._id}`)
  r = await http('POST', '/classroom/room/idle', { bearer: aj.data.token })
  ok(r.status === 403, 'the tutor cannot be signed out as idle')
  r = await http('POST', '/classroom/room/idle', { bearer: qListen.data.token })
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  const qp = call.participants.find(p => p.identity === `obs:${qcm._id}`)
  ok(r.status === 200 && qp.intervals.at(-1).leftAt && qp.intervals.at(-1).leftReason === 'idle', 'idle listener: time closed, marked idle', qp)
  ok(lkCalls('removeParticipant').some(x => x[1] === aj.data.room && x[2] === `obs:${qcm._id}`), '…and taken out of the room')
  r = await http('POST', '/classroom/room/point', { bearer: qListen.data.token, body: { verseKey: '2:61', position: 4 } })
  ok(r.status === 401 && r.data.code === 'signed_out', 'after the idle sign-out the old token is refused in the room (no point-outs)', r)
  qListen = await http('POST', `/portal/classroom/sessions/${aiSession._id}/join`, { user: qcm, body: { mode: 'listen' } })
  await hook('participant_joined', aj.data.room, `obs:${qcm._id}`)
  r = await http('GET', '/classroom/room/state', { bearer: qListen.data.token })
  ok(qListen.status === 200 && r.status === 200, 'joining again gives a token that works')

  console.log('\nTalk to teacher (B4)')
  ok(qListen.data.features.whisper === true, 'the listener is told they can talk to the teacher')
  r = await http('POST', '/classroom/room/whisper', { bearer: aj.data.token, body: { on: true } })
  ok(r.status === 403, 'the tutor cannot whisper')
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true } })
  let up = lkCalls('updateParticipant').at(-1)
  ok(r.status === 200 && up[2] === `obs:${qcm._id}` && up[3].permission.canPublish === true && up[3].permission.hidden === false && JSON.stringify(up[3].permission.canPublishSources) === '[2]', 'whisper on: the listener may publish the microphone only', up?.[3])
  let wd = lkCalls('sendData').at(-1)
  ok(wd[2].type === 'whisper' && wd[2].on === true && wd[3].topic === 'whisper' && wd[3].destinationIdentities.join() === `tutor:${tutor._id},obs:${qcm._id}`, 'only the tutor (and the listener) are told', wd?.[3])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.whispers.length === 1 && !call.whispers[0].endedAt && String(call.whispers[0].userId) === String(qcm._id), 'the whisper is recorded on the call')
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: false } })
  up = lkCalls('updateParticipant').at(-1)
  ok(r.status === 200 && up[3].permission.canPublish === false && up[3].permission.hidden === true, 'whisper off: back to hidden and silent', up?.[3])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.whispers[0].endedAt, '…and its end recorded')

  console.log('\nSpeak to everyone (Dec 2026)')
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true, to: 'tutor' } })
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true, to: 'everyone' } })
  up = lkCalls('updateParticipant').at(-1)
  wd = lkCalls('sendData').at(-1)
  ok(r.status === 200 && r.data.to === 'everyone' && up[3].permission.canPublish === true && JSON.stringify(up[3].permission.canPublishSources) === '[2]', 'switching to everyone keeps the microphone (only) on', r.data)
  ok(wd[2].type === 'whisper' && wd[2].on === true && wd[2].to === 'everyone' && wd[2].name && !(wd[3].destinationIdentities || []).length, 'the whole room is told (the student page plays the voice and shows who it is)', wd?.[3])
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  let ws = call.whispers.slice(-2)
  ok(ws[0].to === 'tutor' && ws[0].endedAt && ws[1].to === 'everyone' && !ws[1].endedAt, 'the log closes the teacher-only stretch and opens an everyone one', ws)
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true, to: 'tutor' } })
  wd = lkCalls('sendData').at(-1)
  ok(r.data.to === 'tutor' && wd[2].to === 'tutor' && !(wd[3].destinationIdentities || []).length, 'back to teacher only: still told to everyone, so the student page stops playing it')
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true, to: 'nonsense' } })
  ok(r.data.to === 'tutor', 'an unknown audience means teacher only')
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true, to: 'everyone' } })
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: false, to: 'everyone' } })
  up = lkCalls('updateParticipant').at(-1)
  wd = lkCalls('sendData').at(-1)
  ok(r.status === 200 && up[3].permission.canPublish === false && up[3].permission.hidden === true && wd[2].on === false && !(wd[3].destinationIdentities || []).length, 'stop: hidden and silent again, the whole room is told')
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(call.whispers.every(w => w.endedAt) && call.whispers.filter(w => w.to === 'everyone').length === 2, 'every stretch is closed, both everyone stretches kept', call.whispers)
  const vis = await http('POST', `/portal/classroom/sessions/${aiSession._id}/join`, { user: admin, body: { mode: 'visible' } })
  await http('POST', '/classroom/room/whisper', { bearer: vis.data.token, body: { on: true } })
  await http('POST', '/classroom/room/whisper', { bearer: vis.data.token, body: { on: false } })
  up = lkCalls('updateParticipant').at(-1)
  ok(up[3].permission.canPublish === true && up[3].permission.hidden === false, 'a visible joiner goes back to visible with full rights')
  await http('PUT', '/portal/classroom/settings', { user: admin, body: { whisper: { enabled: false } } })
  r = await http('POST', '/classroom/room/whisper', { bearer: qListen.data.token, body: { on: true } })
  ok(r.status === 403 && r.data.code === 'whisper_off', 'switched off in settings → refused')
  await http('PUT', '/portal/classroom/settings', { user: admin, body: { whisper: { enabled: true } } })

  // Pointing out a mistake from the lesson panel (QC "mistakes pointed out")
  r = await http('POST', '/classroom/room/point', { bearer: qListen.data.token, body: { verseKey: '2:61', position: 4, word: 'لَنْ' } })
  wd = lkCalls('sendData').at(-1)
  ok(r.status === 200 && r.data.id && wd[2].type === 'point' && wd[2].verseKey === '2:61' && wd[2].position === 4 && wd[3].topic === 'lesson' && wd[3].destinationIdentities.join() === `tutor:${tutor._id}` && !wd[2].userId, 'a listener points out a word: only the tutor is told', wd?.[2])
  r = await http('POST', '/classroom/room/point', { bearer: qListen.data.token, body: { qaidaLesson: 2, qaidaPage: 1, line: 3, cell: 0 } })
  ok(r.status === 200, 'a Qaida cell can be pointed out too')
  r = await http('POST', '/classroom/room/point', { bearer: qListen.data.token, body: { verseKey: 'nope', position: 4 } })
  ok(r.status === 400 && r.data.code === 'bad_point', 'a point with no word is refused')
  r = await http('POST', '/classroom/room/point', { bearer: aj.data.token, body: { verseKey: '2:61', position: 4 } })
  ok(r.status === 403, 'the tutor does not point things out to themselves')
  call = await ClassCall.findOne({ roomName: qListen.data.room }).lean()
  ok(call.points.length === 2 && String(call.points[0].userId) === String(qcm._id) && call.points[0].word === 'لَنْ', 'both points are kept on the call', call.points)

  r = await http('GET', '/portal/classroom/qc-activity', { user: admin })
  const qa = r.data?.rows?.find(x => x.userId === String(qcm._id))
  ok(r.status === 200 && qa && qa.classes >= 2 && qa.idleSignOuts === 1 && qa.alertsSeen >= 1 && qa.hiddenMinutes === qa.minutes && qa.mistakesPointed === 2, 'QC activity: classes, idle sign-outs, alerts seen, hidden minutes, mistakes pointed out', qa)
  ok(r.data.rows.some(x => x.userId === String(admin._id)), 'everyone who can listen in is listed')
  ok(!r.data.rows.some(x => x.userId === String(coord._id)), 'a board-only coordinator (cannot listen) with no activity is not')
  r = await http('GET', '/portal/classroom/qc-activity?from=2020-01-01&to=2020-01-02', { user: admin })
  ok(r.data.rows.find(x => x.userId === String(qcm._id))?.minutes === 0, 'a range with no classes → zero')
  r = await http('GET', '/portal/classroom/qc-activity', { user: tUser })
  ok(r.status === 403, 'a tutor has no QC report')
  r = await http('POST', `/portal/classroom/calls/${call._id}/summary`, { user: admin })
  ok(r.status === 200 && ['skipped', 'failed', 'ready'].includes(r.data.summary?.status), 'summary: handled without crashing (2 lines → skipped)', r.data)

  console.log('\nAudit fixes (Dec 2026)')
  // A listener who listened hidden, then joins visibly: each visit keeps its own way in.
  await hook('participant_left', aj.data.room, `obs:${qcm._id}`)
  const qVis = await http('POST', `/portal/classroom/sessions/${aiSession._id}/join`, { user: qcm, body: { mode: 'visible' } })
  await hook('participant_joined', aj.data.room, `obs:${qcm._id}`)
  let ac = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  const qp2 = ac.participants.find(p => p.identity === `obs:${qcm._id}`)
  ok(qVis.data.hidden === false && qp2.hidden === false && qp2.intervals.at(-1).hidden === false && qp2.intervals[0].hidden === true, 'hidden visits stay hidden, the visible one is visible', qp2.intervals)
  r = await http('GET', `/portal/classroom/calls/${ac._id}`, { user: tUser })
  const seenByTutor = r.data.participants.find(p => p.identity === `obs:${qcm._id}`)
  ok(r.status === 200 && seenByTutor && seenByTutor.intervals.length === 1 && seenByTutor.intervals[0].hidden === false, "the tutor's report shows only the visible visit", seenByTutor)
  r = await http('GET', `/portal/classroom/calls/${ac._id}`, { user: admin })
  ok(r.data.participants.find(p => p.identity === `obs:${qcm._id}`).intervals.length === qp2.intervals.length, 'monitors see every visit')
  await ClassCall.updateOne({ roomName: aj.data.room }, { $set: { 'participants.$[p].intervals': [
    { joinedAt: new Date(Date.now() - 30 * 60_000), leftAt: new Date(Date.now() - 20 * 60_000), hidden: true },
    { joinedAt: new Date(Date.now() - 10 * 60_000), hidden: false },
  ] } }, { arrayFilters: [{ 'p.identity': `obs:${qcm._id}` }] })
  r = await http('GET', '/portal/classroom/qc-activity', { user: admin })
  const qa2 = r.data.rows.find(x => x.userId === String(qcm._id))
  ok(qa2.hiddenMinutes >= 10 && qa2.visibleMinutes >= 10, 'QC minutes split per visit, not by the last way in', qa2)

  // A tutor cannot send a supervisor away; another supervisor can (below).
  r = await http('POST', '/classroom/room/remove', { bearer: aj.data.token, body: { identity: `obs:${qcm._id}` } })
  ok(r.status === 403, 'the tutor cannot remove a supervisor', r)

  // Minutes count from admission: a link student never let in attended 0 minutes.
  const lina = await mkStudent('HID508', 'Lina Noor')
  await StudentLessonState.create({ studentId: lina._id, plan: { setupAt: new Date() } })
  await StudentClassLink.create({ student: lina._id, studentName: lina.name, rollNo: 'HID508', token: 'hid508', url: 'https://meet.google.com/lina-link' })
  const sLina = await mkSession(lina, 4) // early: the waiting room
  const linaT = await http('POST', `/portal/classroom/sessions/${sLina._id}/join`, { user: tUser })
  const linaJ = await http('POST', '/class-links/student/hid508/classroom/join')
  ok(linaJ.data.lobby === true, '(Lina waits in the waiting room)')
  await hook('participant_joined', linaT.data.room, `tutor:${tutor._id}`)
  await hook('participant_joined', linaT.data.room, `student:${lina._id}`)
  await ClassCall.updateOne({ roomName: linaT.data.room }, { $set: { 'participants.$[].intervals.$[].joinedAt': new Date(Date.now() - 5 * 60_000) } })
  await hook('room_finished', linaT.data.room)
  ac = await ClassCall.findOne({ roomName: linaT.data.room }).lean()
  ok(ac.attendance.studentMinutes === 0 && ac.attendance.tutorMinutes >= 4, "never admitted → 0 minutes in class (the tutor's still count)", ac.attendance)
  ok(!(await ClassSession.findById(sLina._id).lean()).computedDuration, '…and no class duration from the waiting room')
  // Dec 2026: at class time a link joiner goes straight in; one who came early is let in at the start.
  const nida = await mkStudent('HID591', 'Nida Ali')
  await StudentLessonState.create({ studentId: nida._id, plan: { setupAt: new Date() } })
  await StudentClassLink.create({ student: nida._id, studentName: nida.name, rollNo: 'HID591', token: 'hid591', url: 'https://meet.google.com/nida-link' })
  const sNida = await mkSession(nida, -1)
  const nidaJ = await http('POST', '/class-links/student/hid591/classroom/join')
  ok(nidaJ.status === 200 && nidaJ.data.lobby === false && claims(nidaJ.data.token).video.canPublish === true, 'at class time a link joiner goes straight in, no asking', nidaJ.data)
  await ClassSession.updateOne({ _id: sNida._id }, { $set: pktSlot(4) })
  const early = await http('POST', '/class-links/student/hid591/classroom/join')
  ok(early.data.lobby === true, 'before the start the same link waits in the waiting room')
  await hook('participant_joined', early.data.room, `student:${nida._id}`)
  await ClassSession.updateOne({ _id: sNida._id }, { $set: pktSlot(-1) })
  await runClassroomJobs()
  const nidaCall = await ClassCall.findOne({ roomName: early.data.room }).lean()
  const np = nidaCall.participants.find(p => p.identity === `student:${nida._id}`)
  const upN = lkCalls('updateParticipant').filter(x => x[2] === `student:${nida._id}`).at(-1)
  ok(np?.admittedAt && upN?.[3]?.permission?.canPublish === true, 'the class starts → the early student is let in by themselves', { np, upN })

  // 12 Dec 2026 (client): nobody joined at all → no alert of any kind (the student may be on leave, the tutor moved).
  const rafi = await mkStudent('HID592', 'Rafi Khan')
  const sRafi = await mkSession(rafi, -8)
  await Notification.deleteMany({ type: 'classroom_alert' })
  await runClassroomJobs()
  await runClassroomJobs()
  ok(await Notification.countDocuments({ type: 'classroom_alert', 'payload.sessionId': String(sRafi._id) }) === 0, 'nobody joined 8 min after the start → no alert to the monitors')

  ok(minutesPresent(admittedIntervals([{ joinedAt: new Date(0), leftAt: new Date(10 * 60_000), waiting: true, admittedAt: new Date(4 * 60_000) }, { joinedAt: new Date(20 * 60_000), leftAt: new Date(25 * 60_000) }])) === 11, 'admitted after 4 min of a 10-min visit + a 5-min visit = 11 min')

  // Back-to-back classes: the student link goes to the one on now.
  const bea = await mkStudent('HID509', 'Bea Saleem')
  await StudentLessonState.create({ studentId: bea._id, plan: { setupAt: new Date() } })
  const beaUser = await mkUser('Bea Saleem', 'student', { linkedStudentId: bea._id })
  await StudentClassLink.create({ student: bea._id, studentName: bea.name, rollNo: 'HID509', token: 'hid509', url: 'https://meet.google.com/bea-link' })
  const sBeaPrev = await mkSession(bea, -32)
  const sBeaNow = await mkSession(bea, -2)
  r = await http('GET', '/class-links/student/hid509/classroom')
  ok(r.data.sessionId === String(sBeaNow._id), 'back-to-back: the link page picks the class on now, not the one that just ended', [r.data.sessionId, String(sBeaPrev._id)])
  r = await http('GET', '/portal/classroom/mine', { user: beaUser })
  ok(r.data.sessions?.[0]?.sessionId === String(sBeaNow._id), 'back-to-back: My Classes lists the class on now first')

  // A Meet class on now is never interrupted by a classroom class later on.
  const dua = await mkStudent('HID510', 'Dua Fatima')
  await StudentLessonState.create({ studentId: dua._id, plan: { setupAt: new Date() } })
  await StudentClassLink.create({ student: dua._id, studentName: dua.name, rollNo: 'HID510', token: 'hid510', url: 'https://meet.google.com/dua-link' })
  await mkSession(dua, -2, tutor2)
  const sDuaLater = await mkSession(dua, 40)
  r = await http('GET', '/class-links/student/hid510/classroom')
  ok(r.data.available === false, 'Meet class on now → the link page is not sent to the later classroom class', r.data)
  await ClassSession.updateMany({ studentId: dua._id, tutorId: tutor2._id }, { $set: { status: 'completed' } })
  r = await http('GET', '/class-links/student/hid510/classroom')
  ok(r.data.available === true && r.data.sessionId === String(sDuaLater._id), '…once the Meet class is over, the classroom class is next', r.data)

  // A class a person marked missed by hand is not reopened by a late arrival.
  const sHand = await mkSession(bea, -20)
  const handT = await http('POST', `/portal/classroom/sessions/${sHand._id}/join`, { user: tUser })
  await hook('participant_joined', handT.data.room, `tutor:${tutor._id}`)
  await ClassSession.updateOne({ _id: sHand._id }, { $set: { status: 'missed', missedBy: 'tutor', missedReason: 'student_absent', attendance: 'no_show' } })
  await ClassCall.updateOne({ roomName: handT.data.room }, { $set: { 'attendance.outcome': 'missed' } })
  await hook('participant_joined', handT.data.room, `student:${bea._id}`)
  ok((await ClassSession.findById(sHand._id).lean()).status === 'missed', 'missed by hand stays missed when the student turns up')

  // The student hears "you missed it" when the room closes, once.
  const gul = await mkStudent('HID511', 'Gul Bano')
  await StudentLessonState.create({ studentId: gul._id, plan: { setupAt: new Date() } })
  const gulUser = await mkUser('Gul Bano', 'student', { linkedStudentId: gul._id })
  await Student.updateOne({ _id: gul._id }, { $set: { userId: gulUser._id } })
  const sGul = await mkSession(gul, -20)
  const gulT = await http('POST', `/portal/classroom/sessions/${sGul._id}/join`, { user: tUser })
  await hook('participant_joined', gulT.data.room, `tutor:${tutor._id}`)
  lk.present.set(gulT.data.room, [`tutor:${tutor._id}`])
  await runClassroomJobs()
  ok((await ClassSession.findById(sGul._id).lean()).status === 'missed', '(Gul never came → missed)')
  ok(await Notification.countDocuments({ userId: gulUser._id, type: 'session_missed' }) === 0, 'not told while the class is open')
  await hook('room_finished', gulT.data.room)
  await hook('room_started', gulT.data.room)
  await hook('room_finished', gulT.data.room)
  ok(await Notification.countDocuments({ userId: gulUser._id, type: 'session_missed' }) === 1, 'told once the room has closed — and only once')

  // Board: a tutor's two-second reconnect is not "the student waiting 20 min".
  const hanaRoom = hJoin.data.room
  await http('POST', `/portal/classroom/sessions/${sWaiting._id}/join`, { user: tUser })
  await hook('participant_joined', hanaRoom, `tutor:${tutor._id}`)
  await hook('participant_left', hanaRoom, `tutor:${tutor._id}`)
  r = await http('GET', '/portal/classroom/live', { user: admin })
  let hRow = r.data.rows.find(x => x.sessionId === String(sWaiting._id))
  ok(hRow.studentWaitingSince === null, 'the tutor dropped out a moment ago → not counted as waiting yet', hRow)
  // Hana in for 20 min; the tutor came at -6 and left at -2.
  const leftAt = new Date(Date.now() - 2 * 60_000)
  await ClassCall.updateOne({ roomName: hanaRoom }, { $set: { 'participants.$[p].intervals.$[i].joinedAt': new Date(Date.now() - 20 * 60_000) } }, { arrayFilters: [{ 'p.kind': 'student' }, { 'i.leftAt': { $exists: false } }] })
  await ClassCall.updateOne({ roomName: hanaRoom }, { $set: { 'participants.$[p].intervals.$[i].leftAt': leftAt, 'participants.$[p].intervals.$[i].joinedAt': new Date(Date.now() - 6 * 60_000) } }, { arrayFilters: [{ 'p.kind': 'tutor' }, { 'i.leftAt': { $exists: true } }] })
  r = await http('GET', '/portal/classroom/live', { user: admin })
  hRow = r.data.rows.find(x => x.sessionId === String(sWaiting._id))
  ok(hRow.tutorLeft === true && Math.abs(new Date(hRow.studentWaitingSince) - leftAt) < 2000, 'gone 2 min → waiting counted from when the tutor left, marked "tutor left"', hRow)

  // Schedule lists say which classes are in the classroom (for the apps).
  const tagged = await tagClassroomSessions([{ tutorId: { _id: tutor._id } }, { tutorId: tutor2._id }], { studentId: omar._id })
  ok(tagged[0].classroom === true && tagged[0].classroomJoinPath === '/my-class/hid503' && !tagged[1].classroom, "schedule rows: classroom flag + the student's /my-class path; Meet rows untouched", tagged)

  // Removal ends the token's say in the room.
  r = await http('POST', '/classroom/room/remove', { bearer: vis.data.token, body: { identity: `obs:${qcm._id}` } })
  ok(r.status === 200, 'another supervisor can remove a listener')
  r = await http('GET', '/classroom/room/state', { bearer: qVis.data.token })
  ok(r.status === 401 && r.data.code === 'signed_out', "a removed participant's token stops working in the room")

  r = await http('POST', '/classroom/room/end', { bearer: aj.data.token })
  call = await ClassCall.findOne({ roomName: aj.data.room }).lean()
  ok(r.status === 200 && call.status === 'ended' && lkCalls('deleteRoom').some(x => x[1] === aj.data.room), 'tutor ends the class for everyone')

  console.log('\nTurned off again')
  process.env.CLASSROOM_FEATURES = ''
  r = await http('GET', '/portal/classroom/live', { user: admin })
  ok(r.status === 404, 'board gone')
  r = await ai(aj.data.room, batch)
  ok(r.status === 200 && r.data.ignored === 'classroom_off', 'AI events ignored')
  r = await http('GET', '/classroom/room/state', { bearer: aj.data.token })
  ok(r.status === 404, 'in-room calls gone')
} catch (err) {
  fail++
  console.error('\nCRASH', err)
} finally {
  server.close()
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
