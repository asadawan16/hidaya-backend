// Smoke test for class audio recordings (Dec 2026):
//
//   - entitlement + the setting: the room's AI instructions carry `record` only
//     when CLASSROOM_FEATURES has `recording` and Settings switch it on, record
//     alone is enough for the worker to join, and the browser is told
//     (`features.recording`) so the join page and the call say so
//   - the worker's endpoints: secret required, upload-url refused for a call
//     that isn't recorded, sized and keyed per call; done saves one part per
//     key (a retried report is not a second part), a foreign key is refused
//   - listening: list (classroom.listen only; tutors, coordinators and students
//     refused), search, a signed URL per part, the class report shows the part
//     without a link (and nothing for someone who can't listen)
//   - retention: settings 1 to 30 days, a shorter keep time cuts parts already
//     kept, the job deletes expired parts from storage (a storage error leaves
//     the part for next time), deleted parts can't be played and leave the list
//
// Runs against a THROWAWAY database (hidaya_recording_smoke) and drops it.
// LiveKit and storage are stubbed. Needs MONGODB_URI and JWT_SECRET only.
// Run: node scripts/smoke-classroom-recording.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'

process.env.LIVEKIT_URL = 'wss://video.smoke.test'
process.env.LIVEKIT_API_KEY = 'APIsmoke'
process.env.LIVEKIT_API_SECRET = 'smoke-secret-that-is-long-enough-0123456789'
process.env.CLASSROOM_AI_SECRET = 'ai-smoke-secret'
process.env.CLASSROOM_FEATURES = 'classroom,attendance,monitor'

const { default: User } = await import('../models/User.js')
const { default: Role } = await import('../models/Role.js')
const { default: Student } = await import('../models/Student.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: ClassCall } = await import('../models/ClassCall.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { default: StudentLessonState } = await import('../models/StudentLessonState.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { default: portalClassroomRoutes } = await import('../routes/portalClassroomRoutes.js')
const { default: classroomRoutes } = await import('../routes/classroomRoutes.js')
const { setRoomServiceForTests } = await import('../services/livekit.js')
const { setRecordingStoreForTests } = await import('../config/recordingStore.js')
const { purgeExpiredRecordings } = await import('../services/classRecordings.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

const lk = { meta: new Map() }
setRoomServiceForTests({
  async createRoom(o) { lk.meta.set(o.name, o.metadata); return { name: o.name } },
  async updateRoomMetadata(name, md) { lk.meta.set(name, md); return {} },
  async updateParticipant() { return {} },
  async removeParticipant() {},
  async deleteRoom() {},
  async listParticipants() { return [] },
  async sendData() {},
})
const store = { puts: [], gets: [], removed: [], failRemove: false, configured: true }
setRecordingStoreForTests({
  configured: () => store.configured,
  presignPut: async (key) => { store.puts.push(key); return `https://store.test/put/${key}` },
  presignGet: async (key) => { store.gets.push(key); return `https://store.test/get/${key}?sig=1` },
  remove: async (key) => { if (store.failRemove) throw new Error('storage down'); store.removed.push(key) },
})

const SMOKE_DB = 'hidaya_recording_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([ClassCall.init(), ClassroomSettings.init()])

const app = express()
app.use(express.json())
app.use('/api/portal/classroom', portalClassroomRoutes)
app.use('/api/classroom', classroomRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`

const portalToken = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function http(method, path, { user, body, bearer } = {}) {
  const h = {}
  if (user) h.Authorization = `Bearer ${portalToken(user)}`
  if (bearer) h.Authorization = `Bearer ${bearer}`
  if (body !== undefined) h['Content-Type'] = 'application/json'
  const res = await fetch(base + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}
const ai = (path, body, bearer = 'ai-smoke-secret') => http('POST', `/classroom/ai/recording/${path}`, { body, bearer })

function pktSlot(offsetMin, lengthMin = 30) {
  const start = new Date(Date.now() + offsetMin * 60_000 + 5 * 3600_000)
  const end = new Date(start.getTime() + lengthMin * 60_000)
  const hhmm = (d) => d.toISOString().slice(11, 16)
  return { date: new Date(`${start.toISOString().slice(0, 10)}T00:00:00.000Z`), scheduledStart: hhmm(start), scheduledEnd: hhmm(end) }
}
const DAY = 86400_000

try {
  const roles = {}
  for (const key of ['super_admin', 'admin', 'coordinator', 'qci', 'tutor', 'student']) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key] || [], system: true })
  }
  let n = 0
  const mkUser = (name, role, extra = {}) => User.create({ email: `u${++n}@smoke.test`, password: 'Smoke@12345', displayName: name, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('Ali Admin', 'admin')
  const qci = await mkUser('Qamar QCI', 'qci')
  const coord = await mkUser('Cora Coordinator', 'coordinator')
  const tUser = await mkUser('Sana Tutor', 'tutor')
  const tutor = await TutorProfile.create({ tutorId: 'T01', userId: tUser._id, name: 'Sana Tutor', meetLink: 'https://meet.google.com/abc-defg-hij' })
  await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })
  const ahmed = await Student.create({ rollNo: 'HID501', name: 'Ahmed Khan', status: 'active' })
  const omar = await Student.create({ rollNo: 'HID502', name: 'Omar Ali', status: 'active' })
  for (const st of [ahmed, omar]) await StudentLessonState.create({ studentId: st._id, plan: { setupAt: new Date() } })
  const sUser = await mkUser('Ahmed Khan', 'student', { linkedStudentId: ahmed._id })
  const sOld = await ClassSession.create({ studentId: omar._id, tutorId: tutor._id, status: 'scheduled', ...pktSlot(-3) })
  const sNow = await ClassSession.create({ studentId: ahmed._id, tutorId: tutor._id, status: 'scheduled', ...pktSlot(-2) })

  let r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { enabled: true, rollout: 'pilot', pilotTutorIds: [String(tutor._id)] } })
  ok(r.status === 200, 'classroom switched on')

  console.log('\nNot paid for: nothing about recordings exists')
  ok(!r.data.catalog.some(f => f.key === 'recording'), 'not in the settings catalog')
  r = await http('GET', '/portal/classroom/recordings', { user: qci })
  ok(r.status === 404, 'the recordings list is 404', r.status)
  r = await ai('upload-url', { roomName: 'cls_x', seconds: 10, bytes: 100 })
  ok(r.status === 404, 'the worker\'s upload-url is 404', r.status)
  r = await http('POST', `/portal/classroom/sessions/${sOld._id}/join`, { user: tUser })
  ok(r.status === 200 && r.data.features.recording === false, 'the browser is not told about recording', r.data.features)
  const oldCall = await ClassCall.findOne({ sessionId: sOld._id })
  ok(!oldCall.features.ai?.record, 'the room is not asked to record')

  process.env.CLASSROOM_FEATURES = 'classroom,attendance,monitor,recording'
  console.log('\nPaid for, switched off by default')
  r = await http('GET', '/portal/classroom/settings', { user: admin })
  ok(r.data.catalog.some(f => f.key === 'recording') && r.data.settings.recording.enabled === false && r.data.settings.recording.retentionDays === 30, 'in the catalog, off, 30 days', r.data.settings.recording)
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { recording: { enabled: true, retentionDays: 90 } } })
  ok(r.status === 200 && r.data.settings.recording.enabled === true && r.data.settings.recording.retentionDays === 30, 'switched on; more than 30 days is held at 30', r.data.settings.recording)

  console.log('\nThe class is recorded')
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(r.status === 200 && r.data.features.recording === true, 'the browser is told the class is recorded', r.data.features)
  ok(r.data.features.aiMonitoring === false, 'recording alone is not shown as AI monitoring', r.data.features)
  const call = await ClassCall.findOne({ sessionId: sNow._id })
  const md = JSON.parse(lk.meta.get(call.roomName) || '{}')
  ok(md.ai && md.ai.record === true && !md.ai.transcript, 'room metadata: ai = { record } so the worker joins', md.ai)

  console.log('\nWorker endpoints')
  r = await ai('upload-url', { roomName: call.roomName, seconds: 600, bytes: 1_500_000 }, 'wrong')
  ok(r.status === 401, 'a wrong secret is refused', r.status)
  r = await ai('upload-url', { roomName: oldCall.roomName, seconds: 600, bytes: 1_500_000 })
  ok(r.status === 409 && r.data.code === 'not_recorded', 'a call that was not recorded is refused', r.data)
  r = await ai('upload-url', { roomName: 'cls_000000000000000000000000', seconds: 600, bytes: 1_500_000 })
  ok(r.status === 404, 'an unknown room is 404', r.status)
  r = await ai('upload-url', { roomName: call.roomName, seconds: 600, bytes: 0 })
  ok(r.status === 400, 'an empty file is refused', r.status)
  store.configured = false
  r = await ai('upload-url', { roomName: call.roomName, seconds: 600, bytes: 1_500_000 })
  ok(r.status === 503 && r.data.code === 'no_storage', 'no storage set up → 503', r.data)
  store.configured = true
  r = await ai('upload-url', { roomName: call.roomName, seconds: 600, bytes: 1_500_000 })
  const key = r.data?.key
  ok(r.status === 200 && /^class-recordings\/\d{4}-\d{2}\//.test(key) && key.includes(`/${call._id}-`) && key.endsWith('.ogg'), 'a signed PUT for class-recordings/<month>/<callId>-….ogg', r.data)
  ok(r.data.url.includes(key), 'the URL is for that key')
  r = await ai('done', { roomName: call.roomName, key: 'class-recordings/2026-12/someoneelse-abc.ogg', seconds: 600, bytes: 1_500_000 })
  ok(r.status === 400, 'a key for another call is refused', r.status)
  r = await ai('done', { roomName: call.roomName, key, seconds: 612, bytes: 1_520_000 })
  ok(r.status === 200 && r.data.ok && !r.data.duplicate, 'reported', r.data)
  r = await ai('done', { roomName: call.roomName, key, seconds: 612, bytes: 1_520_000 })
  ok(r.status === 200 && r.data.duplicate, 'a retried report is not a second part', r.data)
  const second = (await ai('upload-url', { roomName: call.roomName, seconds: 60, bytes: 150_000 })).data.key
  await ai('done', { roomName: call.roomName, key: second, seconds: 60, bytes: 150_000 })
  let saved = await ClassCall.findById(call._id).lean()
  ok(saved.recordings.length === 2 && saved.recordings[0].seconds === 612 && saved.recordings[0].status === 'ready', 'two parts kept (the room reopened)', saved.recordings)
  const days = Math.round((new Date(saved.recordings[0].expiresAt) - new Date(saved.recordings[0].at)) / DAY)
  ok(days === 30, 'kept for 30 days', days)

  console.log('\nListening')
  r = await http('GET', '/portal/classroom/recordings', { user: tUser })
  ok(r.status === 403, 'a tutor cannot list recordings', r.status)
  r = await http('GET', '/portal/classroom/recordings', { user: coord })
  ok(r.status === 403, 'a coordinator (no classroom.listen) cannot', r.status)
  r = await http('GET', '/portal/classroom/recordings', { user: sUser })
  ok(r.status === 403, 'a student cannot', r.status)
  r = await http('GET', '/portal/classroom/recordings', { user: qci })
  const row = r.data?.rows?.[0]
  ok(r.status === 200 && r.data.total === 1 && row.student.name === 'Ahmed Khan' && row.tutor.name === 'Sana Tutor' && row.parts.length === 2 && row.seconds === 672, 'QCI sees the class with both parts', r.data)
  ok(row.daysLeft === 30 && r.data.retentionDays === 30, 'days left', row)
  ok(!JSON.stringify(r.data).includes('class-recordings/'), 'no storage keys in the list')
  r = await http('GET', '/portal/classroom/recordings?q=omar', { user: qci })
  ok(r.data.total === 0, 'search: another student finds nothing', r.data.total)
  r = await http('GET', '/portal/classroom/recordings?q=hid501', { user: qci })
  ok(r.data.total === 1, 'search by roll number', r.data.total)
  r = await http('GET', '/portal/classroom/recordings?q=sana', { user: qci })
  ok(r.data.total === 1, 'search by tutor', r.data.total)
  r = await http('GET', `/portal/classroom/recordings/${call._id}/${row.parts[0].id}/url`, { user: qci })
  ok(r.status === 200 && r.data.url.startsWith('https://store.test/get/class-recordings/'), 'a signed link to listen', r.data)
  r = await http('GET', `/portal/classroom/recordings/${call._id}/${call._id}/url`, { user: qci })
  ok(r.status === 404, 'an unknown part is 404', r.status)
  r = await http('GET', `/portal/classroom/recordings/${call._id}/${row.parts[0].id}/url`, { user: tUser })
  ok(r.status === 403, 'a tutor cannot get a link', r.status)
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: qci })
  ok(r.status === 200 && r.data.features.recording && r.data.recordings?.length === 2 && r.data.recordings[0].status === 'ready', 'the class report lists the parts', r.data.recordings)
  ok(!JSON.stringify(r.data.recordings).includes('class-recordings/'), 'the report has no keys or links')
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: tUser })
  ok(r.status === 200 && r.data.recordings === null, 'the tutor\'s own report shows no recordings', r.data.recordings)

  console.log('\nRetention')
  r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { recording: { retentionDays: 7 } } })
  ok(r.data.settings.recording.retentionDays === 7, 'keep time set to 7 days')
  saved = await ClassCall.findById(call._id).lean()
  ok(saved.recordings.every(p => Math.round((new Date(p.expiresAt) - new Date(p.at)) / DAY) === 7), 'parts already kept are cut to 7 days', saved.recordings.map(p => p.expiresAt))
  await ClassCall.updateOne({ _id: call._id }, { $set: { 'recordings.0.expiresAt': new Date(Date.now() - 1000) } })
  store.failRemove = true
  ok(await purgeExpiredRecordings() === 0, 'storage down: nothing deleted')
  saved = await ClassCall.findById(call._id).lean()
  ok(saved.recordings[0].status === 'ready', 'the part waits for the next run')
  r = await http('GET', `/portal/classroom/recordings/${call._id}/${row.parts[0].id}/url`, { user: qci })
  ok(r.status === 410, 'but it can no longer be played', r.status)
  store.failRemove = false
  ok(await purgeExpiredRecordings() === 1 && store.removed[0] === key, 'deleted from storage')
  ok(await purgeExpiredRecordings() === 0, 'a second run changes nothing')
  saved = await ClassCall.findById(call._id).lean()
  ok(saved.recordings[0].status === 'deleted' && saved.recordings[0].deletedAt && saved.recordings[1].status === 'ready', 'kept as deleted, with the date; the other part stays')
  r = await http('GET', `/portal/classroom/calls/${call._id}`, { user: qci })
  ok(r.data.recordings[0].status === 'deleted' && r.data.recordings[0].deletedAt, 'the report says it was deleted', r.data.recordings[0])
  r = await http('GET', '/portal/classroom/recordings', { user: qci })
  ok(r.data.total === 1 && r.data.rows[0].parts.length === 1, 'the list shows only the part still kept', r.data.rows[0]?.parts)
  await ClassCall.updateOne({ _id: call._id }, { $set: { 'recordings.1.expiresAt': new Date(Date.now() - 1000) } })
  await purgeExpiredRecordings()
  r = await http('GET', '/portal/classroom/recordings', { user: qci })
  ok(r.data.total === 0, 'with every part deleted the class leaves the list', r.data.total)

  console.log('\nSwitched off')
  await http('PUT', '/portal/classroom/settings', { user: admin, body: { recording: { enabled: false } } })
  await ClassCall.deleteOne({ _id: oldCall._id })
  r = await http('POST', `/portal/classroom/sessions/${sOld._id}/join`, { user: tUser })
  ok(r.status === 200 && r.data.features.recording === false, 'a new class is not recorded once switched off', r.data.features)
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
