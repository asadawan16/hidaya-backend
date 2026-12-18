// What the classroom pages reported about their devices and connections, class
// by class (read-only). The media server's log (hidaya-video/scripts/night-report.sh)
// says a student sent no microphone or left; this says why, from the page itself:
// the microphone was refused, Safari went to the background, the line dropped
// and came back by itself.
//
//   node scripts/classroom-device-report.mjs            the last 14 hours
//   node scripts/classroom-device-report.mjs 30         the last 30 hours
//   node scripts/classroom-device-report.mjs 14 --all   every class, not only those with a problem
//
// Uses MONGODB_URI; the host is printed first. Times are PKT.
import 'dotenv/config'
import mongoose from 'mongoose'
import ClassCall from '../models/ClassCall.js'
import '../models/Student.js'
import '../models/TutorProfile.js'

const hours = Number(process.argv.find(a => /^\d+$/.test(a)) || 14)
const all = process.argv.includes('--all')
const PROBLEMS = new Set(['connect_failed', 'mic_failed', 'mic_off', 'cam_failed', 'audio_blocked', 'hidden', 'dropped', 'rejoin_failed', 'reconnecting'])

const pkt = (d) => new Date(new Date(d).getTime() + 5 * 3600e3).toISOString().slice(11, 19)

const uri = process.env.MONGODB_URI
console.log('DB host:', new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:')).host)
await mongoose.connect(uri)

const since = new Date(Date.now() - hours * 3600e3)
const calls = await ClassCall.find({ scheduledAt: { $gte: since }, 'deviceLog.0': { $exists: true } })
  .select('scheduledAt studentId tutorId deviceLog participants.identity participants.name')
  .populate('studentId', 'name rollNo').populate('tutorId', 'name tutorId')
  .sort({ scheduledAt: 1 }).lean()

const totals = {}
let shown = 0
for (const c of calls) {
  const names = Object.fromEntries((c.participants || []).map(p => [p.identity, p.name]))
  const problems = c.deviceLog.filter(d => PROBLEMS.has(d.event))
  for (const d of c.deviceLog) totals[d.event] = (totals[d.event] || 0) + 1
  if (!all && !problems.length) continue
  shown++
  console.log(`\n${pkt(c.scheduledAt).slice(0, 5)}  ${c.studentId?.name || '?'} ${c.studentId?.rollNo || ''} with ${c.tutorId?.tutorId || c.tutorId?.name || '?'}`)
  const devices = {}
  for (const d of c.deviceLog) if (d.device) devices[d.identity] = d.device
  for (const [id, dev] of Object.entries(devices)) console.log(`    ${d0(id)} ${names[id] || ''}: ${dev}`)
  for (const d of c.deviceLog) {
    if (!all && !PROBLEMS.has(d.event) && !['rejoined', 'visible', 'mic_ok', 'reconnected'].includes(d.event)) continue
    console.log(`    ${pkt(d.at)}  ${d0(d.identity).padEnd(8)} ${d.event.padEnd(14)} ${d.detail || ''}`)
  }
}

function d0(identity) { return String(identity || '').split(':')[0] }

console.log(`\n${calls.length} classes sent device reports in the last ${hours} h; ${shown} shown.`)
console.log('All events:', Object.entries(totals).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none')
await mongoose.disconnect()
