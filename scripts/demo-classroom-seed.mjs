// Seeds a THROWAWAY database with a classroom you can look at in the browser:
// one super admin, two tutors, four students, tonight's classes (some live,
// waiting, upcoming) and two finished calls with alerts, talk time, a
// transcript and a summary — so the Live Classroom board, Settings and the
// class report can be checked without a media server.
//
//   node scripts/demo-classroom-seed.mjs            # seeds hidaya_classroom_demo
// Then start the API against it (env beats .env):
//   MONGODB_URI=<same cluster>/hidaya_classroom_demo?... CLASSROOM_FEATURES=all \
//   LIVEKIT_URL=wss://video.example.test LIVEKIT_API_KEY=APIdemo \
//   LIVEKIT_API_SECRET=<32+ chars> CLASSROOM_AI_SECRET=demo node index.js
// Sign in as classroom.demo@hidaya.test / Demo@123. Refuses any other database.
import 'dotenv/config'
import mongoose from 'mongoose'


const DB = 'hidaya_classroom_demo'
await mongoose.connect(process.env.MONGODB_URI, { dbName: DB })
if (mongoose.connection.name !== DB) { console.error('wrong database'); process.exit(1) }
await mongoose.connection.dropDatabase()

const { default: Role } = await import('../models/Role.js')
const { default: User } = await import('../models/User.js')
const { default: Student } = await import('../models/Student.js')
const { default: TutorProfile } = await import('../models/TutorProfile.js')
const { default: ClassSession } = await import('../models/ClassSession.js')
const { default: ClassCall } = await import('../models/ClassCall.js')
const { default: ClassTranscriptLine } = await import('../models/ClassTranscriptLine.js')
const { default: ClassroomSettings } = await import('../models/ClassroomSettings.js')
const { DEFAULT_ROLE_PERMISSIONS } = await import('../config/permissions.js')

const roles = {}
for (const key of ['super_admin', 'tutor', 'student']) roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
const password = 'Demo@123' // hashed by the User model
const admin = await User.create({ email: 'classroom.demo@hidaya.test', password, displayName: 'Demo Admin', roles: [roles.super_admin._id], status: 'active' })
const tu1 = await User.create({ email: 'sana.tutor@hidaya.test', password, displayName: 'Sana Tariq', roles: [roles.tutor._id], status: 'active' })
const tu2 = await User.create({ email: 'bilal.tutor@hidaya.test', password, displayName: 'Bilal Ahmed', roles: [roles.tutor._id], status: 'active' })
const t1 = await TutorProfile.create({ tutorId: 'T01', userId: tu1._id, name: 'Sana Tariq' })
const t2 = await TutorProfile.create({ tutorId: 'T02', userId: tu2._id, name: 'Bilal Ahmed' })
await User.updateOne({ _id: tu1._id }, { linkedTutorId: t1._id })
await User.updateOne({ _id: tu2._id }, { linkedTutorId: t2._id })

const st = await Promise.all([
  ['HID518', 'Ahmed Khan'], ['HID522', 'Maryam Siddiqui'], ['HID530', 'Yusuf Malik'], ['HID541', 'Aisha Raza'], ['HID544', 'Ibrahim Shah'],
].map(([rollNo, name]) => Student.create({ rollNo, name, status: 'active' })))

function slot(offsetMin, len = 30) {
  const s = new Date(Date.now() + offsetMin * 60_000 + 5 * 3600_000)
  const e = new Date(s.getTime() + len * 60_000)
  return { date: new Date(`${s.toISOString().slice(0, 10)}T00:00:00Z`), scheduledStart: s.toISOString().slice(11, 16), scheduledEnd: e.toISOString().slice(11, 16) }
}
const at = (min) => new Date(Date.now() + min * 60_000)
const mk = (student, tutor, off, extra = {}) => ClassSession.create({ studentId: student._id, tutorId: tutor._id, status: 'scheduled', ...slot(off), ...extra })

const features = { classroom: true, attendance: true, monitor: true, silence_alert: true, cry_alert: true, talk_time: true, transcript: true, summary: true, ai: { transcript: true, talk: true, silence: { minutes: 3 }, cry: { threshold: 0.45, hits: 4, of: 8 } } }
const person = (identity, kind, name, from, to, extra = {}) => ({ identity, kind, name, admittedAt: at(from), intervals: [{ joinedAt: at(from), leftAt: to == null ? undefined : at(to) }], ...extra })

// Live: both in, a crying alert
const sLive = await mk(st[0], t1, -12, { status: 'started', tutorStartedAt: at(-13), attendance: 'on_time', actualStudentJoinTime: at(-11) })
await ClassCall.create({
  sessionId: sLive._id, studentId: st[0]._id, tutorId: t1._id, roomName: `cls_${sLive._id}`, status: 'live', startedAt: at(-13),
  scheduledAt: at(-12), scheduledEndAt: at(18), features, tutorFirstJoinedAt: at(-13), studentFirstJoinedAt: at(-11), aiSeenAt: at(0),
  participants: [person(`tutor:${t1._id}`, 'tutor', 'Sana Tariq', -13), person(`student:${st[0]._id}`, 'student', 'Ahmed', -11)],
  alerts: [{ kind: 'crying', at: at(-2), identity: `student:${st[0]._id}`, score: 0.71 }],
  talk: { tutorSec: 312, studentSec: 248, overlapSec: 9, longestSilenceSec: 41 },
  attendance: { outcome: 'on_time' },
})
// Waiting: the student is in, the tutor isn't
const sWait = await mk(st[1], t2, -7)
await ClassCall.create({
  sessionId: sWait._id, studentId: st[1]._id, tutorId: t2._id, roomName: `cls_${sWait._id}`, status: 'live', startedAt: at(-6),
  scheduledAt: at(-7), scheduledEndAt: at(23), features, studentFirstJoinedAt: at(-6),
  participants: [person(`student:${st[1]._id}`, 'student', 'Maryam', -6, null, { via: 'link' })],
  alerts: [{ kind: 'tutor_late', at: at(-1), durationSec: 300 }],
  attendance: { outcome: 'on_time', tutorLateAlertedAt: at(-1) },
})
// Not started, and upcoming
await mk(st[2], t2, -4)
await mk(st[3], t1, 35)
// Finished earlier tonight, with a transcript and summary
const sDone = await mk(st[4], t1, -95, { status: 'completed', attendance: 'late', tutorStartedAt: at(-96), actualStudentJoinTime: at(-87), computedDuration: 24 })
const done = await ClassCall.create({
  sessionId: sDone._id, studentId: st[4]._id, tutorId: t1._id, roomName: `cls_${sDone._id}`, status: 'ended', startedAt: at(-96), endedAt: at(-63),
  scheduledAt: at(-95), scheduledEndAt: at(-65), features, tutorFirstJoinedAt: at(-96), studentFirstJoinedAt: at(-87),
  participants: [
    person(`tutor:${t1._id}`, 'tutor', 'Sana Tariq', -96, -63),
    { ...person(`student:${st[4]._id}`, 'student', 'Ibrahim', -87, -79), intervals: [{ joinedAt: at(-87), leftAt: at(-79) }, { joinedAt: at(-77), leftAt: at(-63) }] },
    person(`obs:${admin._id}`, 'observer', 'Demo Admin', -80, -74, { hidden: true }),
  ],
  alerts: [{ kind: 'teacher_silent', at: at(-84), durationSec: 200, resolvedAt: at(-82) }],
  talk: { tutorSec: 640, studentSec: 380, overlapSec: 22, longestSilenceSec: 205 },
  attendance: { outcome: 'late', studentMinutes: 22, tutorMinutes: 33 },
  transcriptLines: 6,
  summary: {
    status: 'ready', generatedAt: at(-60),
    text: 'Ibrahim practised Noorani Qaida lesson 7 (joined letters with zabar). He read most lines correctly after one correction and asked good questions about the difference between seen and saad.',
    points: ['Revised lesson 6 letters', 'Read lesson 7 lines 1–8 with zabar', 'Corrected the makhraj of saad twice'],
    followUps: ['Ibrahim dropped out for two minutes — check the family\'s internet', 'Start next class with lines 9–12'],
  },
  chat: [{ id: 'm1', from: `tutor:${t1._id}`, name: 'Sana Tariq', kind: 'tutor', text: 'Please open page 14 of your Qaida.', at: at(-85), masked: false }],
})
const lines = [
  ['tutor', 'Assalamu alaikum Ibrahim, how are you today?', -87],
  ['student', 'Walaikum assalam, I am fine.', -86.5],
  ['tutor', 'MashaAllah. Open your Qaida to lesson seven, line one.', -86],
  ['student', 'Ba, ta, tha with zabar.', -85],
  ['tutor', 'Very good. Now the saad — from the side of the tongue, try again.', -83],
  ['student', 'Saad. Saad.', -82.5],
]
await ClassTranscriptLine.insertMany(lines.map(([kind, text, m], i) => ({
  callId: done._id, sessionId: sDone._id, identity: kind === 'tutor' ? `tutor:${t1._id}` : `student:${st[4]._id}`, kind,
  name: kind === 'tutor' ? 'Sana Tariq' : 'Ibrahim', text, at: at(m), durationMs: 3000, chunkId: `demo-${i}`,
})))

const s = await ClassroomSettings.getSettings()
s.enabled = true
s.rollout = 'pilot'
s.pilotTutorIds = [t1._id, t2._id]
s.transcript.liveCaptions = true
await s.save()

console.log('Seeded', DB, '— sign in as classroom.demo@hidaya.test / Demo@123')
await mongoose.disconnect()
