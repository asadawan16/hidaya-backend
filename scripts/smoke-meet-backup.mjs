// Smoke test for the Google Meet backup switch (PUT /api/portal/classroom/meet-backup):
//
//   - who may flip it (classroom.manage OR class_link.manage; tutors and
//     students refused), the body check, the activity log
//   - ON: tutorInRollout is false for everyone, joins are refused with the
//     class's Meet link (tutor, student account, test tutor), the /my-class page
//     says Meet, /config reports no classroom tutors and `meetBackup.on`,
//     schedule rows aren't tagged, /mine is empty, the board shows only classes
//     that already have a call, the classroom job marks nobody missed, the
//     over-run job no longer spares a "live" call, people in a live call get a
//     `meet_backup` notice with their Meet link; a second ON changes nothing
//   - OFF: everything is back (join works, the job marks the missed class)
//
// Runs against a THROWAWAY database (hidaya_meet_backup_smoke) and drops it.
// LiveKit is stubbed. Needs MONGODB_URI and JWT_SECRET only.
// Run: node scripts/smoke-meet-backup.mjs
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
const { default: ClassSlot } = await import('../models/ClassSlot.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { default: StudentClassLink } = await import('../models/StudentClassLink.js')
const { default: Log } = await import('../models/Log.js')
const { default: StudentLessonState } = await import('../models/StudentLessonState.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')
const { default: portalClassroomRoutes } = await import('../routes/portalClassroomRoutes.js')
const { default: publicClassLinkRoutes } = await import('../routes/publicClassLinkRoutes.js')
const { setRoomServiceForTests } = await import('../services/livekit.js')
const { runClassroomJobs, tutorInRollout, tagClassroomSessions, studentInClassroomOnly, currentClassroomSessionFor, loadState } = await import('../services/classroom.js')
const { autoCompleteOverrunSessions } = await import('../controllers/portalScheduleController.js')

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail === '' ? '' : JSON.stringify(detail)) }
}

// ── LiveKit stub ──
const lk = { present: new Map(), calls: [] }
setRoomServiceForTests({
  async createRoom(o) { lk.calls.push(['createRoom', o.name]); return { name: o.name } },
  async updateRoomMetadata(name) { lk.calls.push(['updateRoomMetadata', name]); return {} },
  async updateParticipant(room, identity, opts) { lk.calls.push(['updateParticipant', room, identity, opts]); return {} },
  async removeParticipant(room, identity) { lk.calls.push(['removeParticipant', room, identity]) },
  async deleteRoom(room) { lk.calls.push(['deleteRoom', room]) },
  async listParticipants(room) { return (lk.present.get(room) || []).map(identity => ({ identity })) },
  async sendData(room, data, kind, opts) { lk.calls.push(['sendData', room, JSON.parse(new TextDecoder().decode(data)), opts]) },
})
const notices = () => lk.calls.filter(c => c[0] === 'sendData' && c[2]?.type === 'meet_backup')

const SMOKE_DB = 'hidaya_meet_backup_smoke'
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
app.use('/api/class-links', publicClassLinkRoutes)
const server = app.listen(0)
const base = `http://127.0.0.1:${server.address().port}/api`

const portalToken = (user) => jwt.sign({ id: user._id, type: 'portal' }, process.env.JWT_SECRET, { expiresIn: '10m' })
async function http(method, path, { user, body } = {}) {
  const h = {}
  if (user) h.Authorization = `Bearer ${portalToken(user)}`
  if (body !== undefined) h['Content-Type'] = 'application/json'
  const res = await fetch(base + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}

function pktSlot(offsetMin, lengthMin = 30) {
  const start = new Date(Date.now() + offsetMin * 60_000 + 5 * 3600_000)
  const end = new Date(start.getTime() + lengthMin * 60_000)
  const hhmm = (d) => d.toISOString().slice(11, 16)
  return { date: new Date(`${start.toISOString().slice(0, 10)}T00:00:00.000Z`), scheduledStart: hhmm(start), scheduledEnd: hhmm(end) }
}

try {
  const roles = {}
  for (const key of ['super_admin', 'admin', 'coordinator', 'tutor', 'student']) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key] || [], system: true })
  }
  roles.links = await Role.create({ key: 'link_keeper', name: 'Link keeper', permissions: ['class_link.read', 'class_link.manage'] })
  let n = 0
  const mkUser = (name, role, extra = {}) => User.create({ email: `u${++n}@smoke.test`, password: 'Smoke@12345', displayName: name, roles: [roles[role]._id], ...extra })
  const admin = await mkUser('Ali Admin', 'admin')
  const keeper = await mkUser('Lina Links', 'links')
  const coord = await mkUser('Cora Coordinator', 'coordinator')
  const tUser = await mkUser('Sana Tutor', 'tutor')
  const tutor = await TutorProfile.create({ tutorId: 'T01', userId: tUser._id, name: 'Sana Tutor', meetLink: 'https://meet.google.com/abc-defg-hij' })
  await User.updateOne({ _id: tUser._id }, { linkedTutorId: tutor._id })

  const ahmed = await Student.create({ rollNo: 'HID501', name: 'Ahmed Khan', status: 'active' })
  const omar = await Student.create({ rollNo: 'HID503', name: 'Omar Ali', status: 'active' })
  const zain = await Student.create({ rollNo: 'HID504', name: 'Zain Raza', status: 'active' })
  const bilal = await Student.create({ rollNo: 'HID505', name: 'Bilal Noor', status: 'active' })
  // Lesson setup done, so the tutor's classroom join isn't stopped by setup_required.
  for (const st of [ahmed, omar, zain, bilal]) await StudentLessonState.create({ studentId: st._id, plan: { setupAt: new Date() } })
  const sUser = await mkUser('Ahmed Khan', 'student', { linkedStudentId: ahmed._id })
  await StudentClassLink.create({ student: omar._id, studentName: omar.name, rollNo: 'HID503', token: 'hid503', url: 'https://meet.google.com/omar-link' })
  await ClassSlot.create({ studentId: omar._id, tutorId: tutor._id, dayOfWeek: 1, startTime: '20:00', endTime: '20:30', active: true, meetLink: 'https://meet.google.com/omar-slot' }).catch(() => null)

  const mkSession = (student, offsetMin, extra = {}) => ClassSession.create({ studentId: student._id, tutorId: tutor._id, status: 'scheduled', ...pktSlot(offsetMin), ...extra })
  const sNow = await mkSession(ahmed, -2)
  const sLink = await mkSession(omar, -1)
  const sMissed = await mkSession(zain, -20)
  const sOver = await mkSession(bilal, -70, { status: 'started', tutorStartedAt: new Date(Date.now() - 70 * 60_000) })

  // Classroom on, the tutor in the pilot.
  let r = await http('PUT', '/portal/classroom/settings', { user: admin, body: { enabled: true, rollout: 'pilot', pilotTutorIds: [String(tutor._id)] } })
  ok(r.status === 200 && r.data.settings.enabled, 'classroom switched on with one pilot tutor')

  console.log('\nBefore: classes are in the classroom')
  r = await http('GET', '/portal/classroom/config', { user: tUser })
  ok(r.data.available && r.data.inRollout === true && r.data.meetBackup?.on === false, 'tutor: in the classroom, backup off', r.data)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(r.status === 200 && r.data.token, 'tutor can join', r.data)

  // A live call (tutor + student in) and a call where only the tutor came for the missed class.
  const live = await ClassCall.findOne({ sessionId: sNow._id })
  live.status = 'live'
  live.participants.push({ identity: `student:${ahmed._id}`, kind: 'student', name: 'Ahmed', via: 'portal', admittedAt: new Date(), intervals: [{ joinedAt: new Date() }] })
  live.participants[0].intervals.push({ joinedAt: new Date() })
  await live.save()
  const missedCall = await ClassCall.create({
    sessionId: sMissed._id, studentId: zain._id, tutorId: tutor._id, roomName: `cls_${sMissed._id}`,
    status: 'live', tutorFirstJoinedAt: new Date(Date.now() - 19 * 60_000), features: { classroom: true, attendance: true, monitor: true },
    participants: [{ identity: `tutor:${tutor._id}`, kind: 'tutor', name: 'Sana Tutor', admittedAt: new Date(), intervals: [{ joinedAt: new Date(Date.now() - 19 * 60_000) }] }],
  })
  lk.present.set(live.roomName, [`tutor:${tutor._id}`, `student:${ahmed._id}`])
  lk.present.set(missedCall.roomName, [`tutor:${tutor._id}`])
  await ClassCall.create({
    sessionId: sOver._id, studentId: bilal._id, tutorId: tutor._id, roomName: `cls_${sOver._id}`, status: 'live',
    features: { classroom: true }, participants: [],
  })

  console.log('\nWho may flip the switch')
  r = await http('PUT', '/portal/classroom/meet-backup', { user: tUser, body: { on: true } })
  ok(r.status === 403, 'a tutor cannot', r.status)
  r = await http('PUT', '/portal/classroom/meet-backup', { user: sUser, body: { on: true } })
  ok(r.status === 403, 'a student cannot', r.status)
  r = await http('PUT', '/portal/classroom/meet-backup', { user: coord, body: { on: true } })
  ok(r.status === 403, 'a coordinator (no classroom.manage / class_link.manage) cannot', r.status)
  r = await http('PUT', '/portal/classroom/meet-backup', { user: keeper, body: { on: 'yes' } })
  ok(r.status === 400, 'a body without true/false is refused', r.status)

  console.log('\nSwitch ON (by someone with class_link.manage only)')
  r = await http('PUT', '/portal/classroom/meet-backup', { user: keeper, body: { on: true } })
  ok(r.status === 200 && r.data.meetBackup.on === true && r.data.changed === true, 'switched on', r.data)
  ok(r.data.meetBackup.changedByName === 'Lina Links' && r.data.meetBackup.changedAt, 'who and when are recorded', r.data.meetBackup)
  const s = await ClassroomSettings.getSettings()
  ok(s.meetBackup.on && String(s.meetBackup.changedBy) === String(keeper._id), 'stored on the settings')
  ok(s.rollout === 'pilot' && s.pilotTutorIds.length === 1, 'the pilot list itself is untouched')
  ok(await Log.countDocuments({ action: 'classroom_meet_backup_on' }) === 1, 'activity log written')
  const n1 = notices()
  const toTutor = n1.find(c => c[1] === live.roomName && c[3]?.destinationIdentities?.includes(`tutor:${tutor._id}`))
  const toStudent = n1.find(c => c[1] === live.roomName && c[3]?.destinationIdentities?.includes(`student:${ahmed._id}`))
  ok(toTutor && toTutor[2].url === 'https://meet.google.com/abc-defg-hij' && toTutor[3].topic === 'notice', 'the tutor in a live call is told, with the Meet link', n1)
  ok(toStudent && toStudent[2].url === 'https://meet.google.com/abc-defg-hij', 'the student in a live call is told, with the Meet link')
  ok(n1.some(c => c[1] === missedCall.roomName), 'every live call is told')
  ok(r.data.callsTold >= 2, 'reply counts the calls told', r.data.callsTold)

  const before = notices().length
  r = await http('PUT', '/portal/classroom/meet-backup', { user: admin, body: { on: true } })
  ok(r.status === 200 && r.data.changed === false && notices().length === before, 'a second ON changes nothing and tells nobody again')
  ok(await Log.countDocuments({ action: 'classroom_meet_backup_on' }) === 1, 'no second log line')

  console.log('\nWhile ON: every class uses Meet')
  let state = await loadState()
  ok(tutorInRollout(state.settings, tutor._id) === false, 'tutorInRollout is false for the pilot tutor')
  r = await http('GET', '/portal/classroom/config', { user: tUser })
  ok(r.data.available === true && r.data.meetBackup.on === true, 'config: still available (history and reports), backup on', r.data)
  ok(r.data.inRollout === false && r.data.rollout === 'pilot' && r.data.pilotTutorIds.length === 0, 'config: no classroom tutors', r.data)
  r = await http('GET', '/portal/classroom/config', { user: sUser })
  ok(Array.isArray(r.data.classroomTutorIds) && r.data.classroomTutorIds.length === 0, 'student config: none of their tutors in the classroom', r.data)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(r.status === 409 && r.data.code === 'not_in_rollout' && r.data.meetBackup === true && r.data.fallbackUrl === 'https://meet.google.com/abc-defg-hij', 'tutor join refused with the Meet link', r.data)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: sUser })
  ok(r.status === 409 && r.data.code === 'not_in_rollout', 'student account join refused', r.data)
  r = await http('GET', '/portal/classroom/mine', { user: tUser })
  ok(r.status === 200 && r.data.sessions.length === 0, 'the tutor has no classroom classes', r.data)
  r = await http('GET', '/class-links/student/hid503/classroom')
  ok(r.status === 200 && r.data.available === false, 'the /my-class page goes to Meet', r.data)
  r = await http('POST', '/class-links/student/hid503/classroom/join', { body: {} })
  ok(r.status === 409 && r.data.code === 'not_in_rollout' && r.data.meetBackup === true && r.data.fallbackUrl === 'https://meet.google.com/omar-link', 'the /my-class classroom page is sent to the Meet link', r.data)
  ok(await studentInClassroomOnly(omar._id, state) === false, 'studentInClassroomOnly is false')
  ok(await currentClassroomSessionFor(omar._id, state) === null, 'currentClassroomSessionFor is null')
  const rows = [{ tutorId: tutor._id }, { tutorId: { _id: tutor._id } }]
  await tagClassroomSessions(rows)
  ok(rows.every(x => !x.classroom), 'schedule rows are not tagged as classroom classes')
  r = await http('GET', '/portal/classroom/live', { user: admin })
  const liveIds = (r.data?.rows || []).map(x => x.sessionId)
  ok(r.status === 200 && r.data.meetBackup === true && liveIds.includes(String(sNow._id)) && !liveIds.includes(String(sLink._id)), 'the board shows only classes that already have a call', r.data)
  await runClassroomJobs()
  ok((await ClassSession.findById(sMissed._id)).status === 'scheduled', 'the classroom job marks nobody missed')
  const closed = await autoCompleteOverrunSessions()
  ok(closed >= 1 && (await ClassSession.findById(sOver._id)).status === 'completed', 'the over-run job closes a class whose "live" call is stale', closed)

  console.log('\nSwitch OFF')
  r = await http('PUT', '/portal/classroom/meet-backup', { user: admin, body: { on: false } })
  ok(r.status === 200 && r.data.meetBackup.on === false && r.data.changed === true && r.data.meetBackup.changedByName === 'Ali Admin', 'switched off', r.data)
  ok(await Log.countDocuments({ action: 'classroom_meet_backup_off' }) === 1, 'activity log written')
  state = await loadState()
  ok(tutorInRollout(state.settings, tutor._id) === true, 'the pilot tutor is back in the classroom')
  r = await http('GET', '/portal/classroom/config', { user: tUser })
  ok(r.data.inRollout === true && r.data.pilotTutorIds.includes(String(tutor._id)), 'config lists the pilot again', r.data)
  r = await http('POST', `/portal/classroom/sessions/${sNow._id}/join`, { user: tUser })
  ok(r.status === 200 && r.data.token, 'tutor can join again', r.data)
  r = await http('GET', '/class-links/student/hid503/classroom')
  ok(r.status === 200 && r.data.available === true, 'the /my-class page goes to the classroom again', r.data)
  await runClassroomJobs()
  ok((await ClassSession.findById(sMissed._id)).status === 'missed', 'the classroom job marks the missed class again')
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
