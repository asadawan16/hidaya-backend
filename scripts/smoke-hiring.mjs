// Smoke test for Phase 2 D6 — the tutor hiring pipeline.
//
// Covers:
//   • the public careers form: required fields, the bot trap, no duplicate card
//     for someone who applies twice (same email, or the same phone however it
//     is written) — a repeat only fills empty fields and notes what differs,
//     "new application" note to hiring managers
//   • plain 400s for an empty name, a bad interview date, a blank mark
//   • a rejected card: its test login is switched off, it can't be hired, and
//     reopening it switches the login back on
//   • the board: open cards + counts, stuck cards, search, who can read / manage
//   • moving stages (history kept), rejecting with a reason, no moving a hired card
//   • test marks; the English-test login (candidate role = English Coach only)
//   • hiring: the test login becomes a tutor with a profile; hiring someone
//     without one makes a new login; a used email is refused
//   • the daily "waiting too long" note: once a day per person, never before 9 AM
//
// Runs against a THROWAWAY database (dbName hidaya_hiring_smoke) and drops it.
// Needs MONGODB_URI and JWT_SECRET only. Run: node scripts/smoke-hiring.mjs
import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import TutorProfile from '../models/TutorProfile.js'
import TutorApplication from '../models/TutorApplication.js'
import Notification from '../models/Notification.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'
import { runHiringReminders, stuckInfo } from '../controllers/portalHiringController.js'
import portalHiringRoutes from '../routes/portalHiringRoutes.js'
import publicCareersRoutes from '../routes/publicCareersRoutes.js'

let pass = 0, fail = 0
const ok = (c, m, detail = '') => {
  if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m, detail) }
}

const SMOKE_DB = 'hidaya_hiring_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()

const app = express()
app.use(express.json())
app.use('/api/portal/hiring', portalHiringRoutes)
app.use('/api/public/careers', publicCareersRoutes)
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
const DAY = 86400_000

try {
  const roles = {}
  for (const key of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  }
  const mkUser = (n, role) => User.create({ email: `${n}@smoke.test`, password: 'Smoke@12345', displayName: n, roles: [roles[role]._id], status: 'active' })
  const admin = await mkUser('admin', 'admin')
  const coord = await mkUser('coord', 'coordinator')
  const tutor = await mkUser('tutor', 'tutor')

  console.log('\nThe careers form')
  let r = await call(null, 'POST', '/public/careers', { name: 'A' })
  ok(r.status === 400, 'a name and a way to reach them are needed', JSON.stringify(r.data))
  r = await call(null, 'POST', '/public/careers', { name: 'Bot', phone: '123', website: 'http://spam' })
  ok(r.status === 201 && !(await TutorApplication.exists({ name: 'Bot' })), 'the bot trap answers 201 and saves nothing')
  r = await call(null, 'POST', '/public/careers', { name: 'Ayesha Noor', email: 'Ayesha@Example.com', phone: '+92 300 1234567', city: 'Lahore', subjects: ['nazra', 'tajweed', 'magic'], experienceYears: '4', cvUrl: 'javascript:alert(1)', about: 'Hafiza, 4 years teaching' })
  ok(r.status === 201, 'a teacher applies')
  let a1 = await TutorApplication.findOne({ name: 'Ayesha Noor' }).lean()
  ok(a1?.email === 'ayesha@example.com' && a1.subjects.join() === 'nazra,tajweed' && a1.experienceYears === 4 && a1.cvUrl === '' && a1.stage === 'applied', 'saved cleanly (email lower-cased, unknown subject and unsafe link dropped)', JSON.stringify(a1))
  ok(await Notification.countDocuments({ type: 'hiring_new', userId: admin._id }) === 1, 'hiring managers are told')
  ok(await Notification.countDocuments({ type: 'hiring_new', userId: coord._id }) === 0, 'readers are not')
  r = await call(null, 'POST', '/public/careers', { name: 'Ayesha Noor', email: 'ayesha@example.com', city: 'Lahore' })
  ok(r.status === 201 && await TutorApplication.countDocuments({ email: 'ayesha@example.com' }) === 1, 'applying again makes no second card')
  r = await call(null, 'POST', '/public/careers', { name: 'Hijacker', email: 'ayesha@example.com', about: 'Replaced', country: 'Pakistan' })
  a1 = await TutorApplication.findOne({ email: 'ayesha@example.com' }).lean()
  ok(r.status === 201 && a1.name === 'Ayesha Noor' && a1.about === 'Hafiza, 4 years teaching', 'a repeat never overwrites what the card says', JSON.stringify({ n: a1.name, a: a1.about }))
  ok(a1.country === 'Pakistan' && /Applied again on \d{4}-\d{2}-\d{2} with different details: name "Hijacker"; about "Replaced"/.test(a1.notes), 'it fills only empty fields and lists what differs in the notes', a1.notes)
  await call(null, 'POST', '/public/careers', { name: 'Bilal Ahmed', phone: '03211234567', subjects: ['hifz'] })
  r = await call(null, 'POST', '/public/careers', { name: 'Bilal Ahmed', phone: '+92 321-1234567', city: 'Multan' })
  const bilals = await TutorApplication.find({ name: 'Bilal Ahmed' }).lean()
  ok(r.status === 201 && bilals.length === 1 && bilals[0].city === 'Multan' && bilals[0].phone === '03211234567', 'the same phone written another way is the same applicant', JSON.stringify(bilals.map(b => b.phone)))

  console.log('\nThe board')
  r = await call(coord, 'GET', '/portal/hiring')
  ok(r.status === 200 && r.data.records.length === 2 && r.data.counts.applied === 2, 'a coordinator reads the board', JSON.stringify(r.data?.counts))
  r = await call(coord, 'PATCH', `/portal/hiring/${a1._id}`, { notes: 'x' })
  ok(r.status === 403, 'but cannot change it')
  r = await call(tutor, 'GET', '/portal/hiring')
  ok(r.status === 403, 'tutors cannot see hiring')
  await TutorApplication.updateOne({ _id: a1._id }, { $set: { stageEnteredAt: new Date(Date.now() - 4 * DAY) } })
  r = await call(admin, 'GET', '/portal/hiring?q=lahore')
  ok(r.data.records.length === 1 && r.data.records[0].stuck === true && r.data.records[0].daysInStage === 4 && r.data.stuck === 1, 'search finds her; 4 days in Applied is stuck (limit 2)', JSON.stringify(r.data.records[0] && { s: r.data.records[0].stuck, d: r.data.records[0].daysInStage }))
  ok(stuckInfo({ stage: 'training', stageEnteredAt: new Date(Date.now() - 10 * DAY) }).stuck === false, 'training gets two weeks')

  console.log('\nMoving through the stages')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/stage`, { stage: 'interview', note: 'Strong CV' })
  ok(r.status === 200 && r.data.stage === 'interview' && r.data.daysInStage === 0 && r.data.stuck === false, 'to Interview — the clock restarts')
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { interview: { at: '2026-12-05T15:00:00Z', notes: 'Clear tajweed' }, owner: String(coord._id) })
  ok(r.status === 200 && r.data.interview.notes === 'Clear tajweed' && String(r.data.owner) === String(coord._id), 'interview time, notes and an owner')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/stage`, { stage: 'hired' })
  ok(r.status === 400, 'Hire is its own button, not a stage move')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/tests`, { kind: 'recitation', score: 88, note: 'Good makharij' })
  ok(r.status === 200 && r.data.testResults[0].score === 88, 'a recitation mark')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/tests`, { kind: 'recitation', score: 120 })
  ok(r.status === 400, 'marks are 0–100')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/tests`, { kind: 'recitation', score: '' })
  ok(r.status === 400 && /0 to 100/.test(r.data.error), 'a blank mark is refused, not saved as 0', JSON.stringify(r.data))
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { name: '' })
  ok(r.status === 400 && /name/i.test(r.data.error), 'an empty name is a plain 400', JSON.stringify(r.data))
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { interview: { at: 'not a date' } })
  ok(r.status === 400 && /interview date/.test(r.data.error), 'a bad interview date is a plain 400', JSON.stringify(r.data))
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { email: 'nope' })
  ok(r.status === 400, 'a bad email is refused')
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { city: 'Lahore Cantt', subjects: ['nazra', 'tajweed', 'qaida'], experienceYears: 5 })
  ok(r.status === 200 && r.data.city === 'Lahore Cantt' && r.data.subjects.length === 3 && r.data.experienceYears === 5 && r.data.name === 'Ayesha Noor', 'details can be edited')
  r = await call(admin, 'PATCH', `/portal/hiring/${a1._id}`, { experienceYears: 4 })
  r = await call(admin, 'GET', `/portal/hiring/${a1._id}`)
  ok(r.data.stageHistory.length === 2 && r.data.stageHistory[1].stage === 'interview' && r.data.stageHistory[1].note === 'Strong CV' && r.data.stageHistory[1].by === 'admin', 'the history says who moved it and why', JSON.stringify(r.data.stageHistory))

  console.log('\nThe English test login, then hiring')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/candidate-account`)
  ok(r.status === 201 && r.data.email === 'ayesha@example.com' && /^Hid@[0-9a-f]{8}$/.test(r.data.password) && r.data.application.stage === 'test', 'a test login (password shown once); the card moves to Test', JSON.stringify(r.data).slice(0, 160))
  const cand = await User.findOne({ email: 'ayesha@example.com' }).populate('roles').lean()
  ok(cand.roles.length === 1 && cand.roles[0].key === 'candidate' && cand.roles[0].permissions.join() === 'coach.practice', 'the candidate role holds only the English Coach')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/candidate-account`)
  ok(r.status === 409, 'only one test login')
  r = await call(admin, 'GET', `/portal/hiring/${a1._id}`)
  ok(r.data.candidate?.email === 'ayesha@example.com' && Array.isArray(r.data.coach), 'the card shows the login and their English Coach calls')

  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/hire`, { tutorId: 'T-AYE' })
  ok(r.status === 201 && r.data.tutor.tutorId === 'T-AYE' && r.data.keptTestLogin === true && r.data.password === null, 'hired: the test login becomes the tutor login', JSON.stringify(r.data).slice(0, 200))
  const hired = await User.findById(cand._id).populate('roles').lean()
  const prof = await TutorProfile.findOne({ tutorId: 'T-AYE' }).lean()
  ok(hired.roles.map(x => x.key).join() === 'tutor' && String(hired.linkedTutorId) === String(prof._id) && prof.name === 'Ayesha Noor', 'tutor role, linked to a new tutor profile')
  ok(/Experience: 4 years/.test(prof.notes), 'what they told us lands in the profile notes')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/hire`)
  ok(r.status === 409, 'not twice')
  r = await call(admin, 'POST', `/portal/hiring/${a1._id}/stage`, { stage: 'review' })
  ok(r.status === 409, 'a hired card stays hired')

  const a2 = await TutorApplication.findOne({ name: 'Bilal Ahmed' })
  r = await call(admin, 'POST', `/portal/hiring/${a2._id}/hire`)
  ok(r.status === 400, 'no email, no login — asked for one')
  r = await call(admin, 'PATCH', `/portal/hiring/${a2._id}`, { email: 'tutor@smoke.test' })
  r = await call(admin, 'POST', `/portal/hiring/${a2._id}/hire`)
  ok(r.status === 409, 'an email already used by a portal account is refused')
  r = await call(admin, 'PATCH', `/portal/hiring/${a2._id}`, { email: 'bilal@example.com' })
  r = await call(admin, 'POST', `/portal/hiring/${a2._id}/hire`)
  ok(r.status === 201 && r.data.password && /^T\d+$/.test(r.data.tutor.tutorId), 'without a test login: a new tutor login and the next tutor ID', JSON.stringify(r.data?.tutor))

  r = await call(null, 'POST', '/public/careers', { name: 'Late Applicant', email: 'late@example.com' })
  const a3 = await TutorApplication.findOne({ name: 'Late Applicant' })
  r = await call(admin, 'POST', `/portal/hiring/${a3._id}/candidate-account`)
  ok(r.status === 201, 'a test login for the late applicant')
  const lateUser = () => User.findOne({ email: 'late@example.com' }).lean()
  r = await call(admin, 'POST', `/portal/hiring/${a3._id}/stage`, { stage: 'rejected', rejectedReason: 'No Hifz' })
  ok(r.status === 200 && r.data.stage === 'rejected' && r.data.rejectedReason === 'No Hifz' && r.data.stuck === false, 'rejected with a reason, never stuck')
  ok((await lateUser()).status === 'suspended', 'rejecting switches off their English test login')
  r = await call(admin, 'POST', `/portal/hiring/${a3._id}/hire`)
  ok(r.status === 409 && /reopen/i.test(r.data.error), 'a rejected applicant can\'t be hired')
  r = await call(admin, 'POST', `/portal/hiring/${a3._id}/stage`, { stage: 'test' })
  ok(r.status === 200 && r.data.stage === 'test' && r.data.rejectedReason === '' && (await lateUser()).status === 'active', 'reopening moves it back and switches the login on')
  r = await call(admin, 'POST', `/portal/hiring/${a3._id}/stage`, { stage: 'rejected', rejectedReason: 'No Hifz' })
  ok(r.status === 200 && (await lateUser()).status === 'suspended', 'rejected again')
  r = await call(admin, 'GET', '/portal/hiring')
  ok(r.data.records.length === 0 && r.data.counts.hired === 2 && r.data.counts.rejected === 1, 'the open board is empty; counts keep the closed ones')

  console.log('\nThe daily note')
  const stuck = await TutorApplication.create({ name: 'Waiting Long', stage: 'review', stageEnteredAt: new Date(Date.parse('2026-12-02T06:00:00Z') - 10 * DAY) })
  ok(await runHiringReminders({ now: new Date('2026-12-02T02:00:00Z') }) === 0, 'not before 9 AM Pakistan time')
  const n1 = await runHiringReminders({ now: new Date('2026-12-02T06:00:00Z') })
  ok(n1 >= 1 && await Notification.countDocuments({ type: 'hiring_stuck', userId: admin._id }) === 1, 'after 9 AM the managers hear about it', String(n1))
  ok(await runHiringReminders({ now: new Date('2026-12-02T09:00:00Z') }) === 0, 'once a day')
  ok(await Notification.countDocuments({ type: 'hiring_stuck', userId: coord._id }) === 0, 'readers are not told')
  ok(stuck.stage === 'review', 'stuck card set up')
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
