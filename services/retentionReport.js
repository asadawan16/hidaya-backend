import Student from '../models/Student.js'
import StudentStatusHistory from '../models/StudentStatusHistory.js'
import { LEAVING_REASONS } from '../utils/leavingReasons.js'

/**
 * Retention (Phase 2, D4): per month, who was studying at the start, who
 * joined, who left and why, and the share kept. A student's status on any day
 * is replayed from their status history (joining date = active; each history
 * row changes it from its effective date), so someone who left and came back
 * is counted correctly. Months are PKT calendar months 'YYYY-MM'.
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const monthStart = (ym) => Date.parse(`${ym}-01T00:00:00+05:00`)
const nextMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}` }
const pktMonth = (d) => new Date(new Date(d).getTime() + 5 * 3600_000).toISOString().slice(0, 7)
const pktDay = (d) => new Date(new Date(d).getTime() + 5 * 3600_000).toISOString().slice(0, 10)
const IMPORTED = /^Imported from Students Data\.xlsx/i

export function monthRange(query = {}, now = new Date()) {
  const cur = pktMonth(now)
  let to = MONTH.test(query.to || '') ? query.to : cur
  let from = MONTH.test(query.from || '') ? query.from : null
  if (!from) { from = to; for (let i = 0; i < 11; i++) { const [y, m] = from.split('-').map(Number); from = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}` } }
  if (from > to) [from, to] = [to, from]
  const months = []
  for (let m = from; m <= to && months.length < 36; m = nextMonth(m)) months.push(m)
  return months
}

const sourceOf = (s) => {
  if (s.referredByStudent) return 'Referred by a student'
  const r = String(s.referredBy || '').trim()
  if (!r) return 'Not recorded'
  return r.length > 40 ? `${r.slice(0, 40)}…` : r.charAt(0).toUpperCase() + r.slice(1).toLowerCase()
}

export async function retentionReport(query = {}) {
  const months = monthRange(query)
  const [students, history] = await Promise.all([
    Student.find().select('joiningDate createdAt referredBy referredByStudent status').lean(),
    StudentStatusHistory.find().select('studentId status effectiveDate createdAt reasonCode comment').sort({ effectiveDate: 1, createdAt: 1 }).lean(),
  ])
  const joinedAt = (s) => new Date(s.joiningDate || s.createdAt).getTime()
  const joinDay = new Map(students.map(s => [String(s._id), pktDay(joinedAt(s))]))
  const byStudent = new Map()
  const unknownDate = new Set()
  for (const h of history) {
    const k = String(h.studentId)
    if (!byStudent.has(k)) byStudent.set(k, [])
    const at = new Date(h.effectiveDate || h.createdAt).getTime()
    // The spreadsheet import wrote "left" rows dated on the JOINING date, so
    // they would show as joined-and-left in the same month. Such a row means
    // "left, date not known": the status still applies, but it isn't counted
    // as a leaver in any month (nor in kept %) — `leftDateUnknown` instead.
    const dateUnknown = h.status === 'left' && (IMPORTED.test(h.comment || '') || pktDay(at) === joinDay.get(k))
    if (dateUnknown) unknownDate.add(k)
    byStudent.get(k).push({ at, status: h.status, reason: h.reasonCode || 'unknown', dateUnknown })
  }
  const statusAt = (s, t) => {
    if (joinedAt(s) >= t) return null // not here yet
    let st = 'active'
    for (const e of byStudent.get(String(s._id)) || []) { if (e.at < t) st = e.status; else break }
    return st
  }
  const studying = (st) => st === 'active' || st === 'leave'

  const rows = months.map(ym => {
    const a = monthStart(ym), b = monthStart(nextMonth(ym))
    let activeAtStart = 0, joins = 0, left = 0
    const leftByReason = {}
    for (const s of students) {
      const startSt = statusAt(s, a)
      if (studying(startSt)) activeAtStart++
      const j = joinedAt(s)
      if (j >= a && j < b) joins++
      // A move into "left" during the month (from anything else).
      let prev = startSt ?? 'active'
      for (const e of byStudent.get(String(s._id)) || []) {
        if (e.at >= b) break
        if (e.at >= a && e.status === 'left' && prev !== 'left' && !e.dateUnknown) {
          left++
          leftByReason[e.reason] = (leftByReason[e.reason] || 0) + 1
        }
        if (e.at >= a) prev = e.status
      }
    }
    const retention = activeAtStart ? Math.max(0, Math.round(((activeAtStart - left) / activeAtStart) * 1000) / 10) : null
    return { month: ym, activeAtStart, joins, left, leftByReason, retention }
  })

  // Students whose (current or past) leaving has no real date.
  const totals = { joins: 0, left: 0, leftByReason: {}, leftDateUnknown: unknownDate.size }
  for (const r of rows) {
    totals.joins += r.joins
    totals.left += r.left
    for (const [k, n] of Object.entries(r.leftByReason)) totals.leftByReason[k] = (totals.leftByReason[k] || 0) + n
  }
  const a = monthStart(months[0]), b = monthStart(nextMonth(months[months.length - 1]))
  const sources = {}
  for (const s of students) { const j = joinedAt(s); if (j >= a && j < b) sources[sourceOf(s)] = (sources[sourceOf(s)] || 0) + 1 }
  totals.sources = Object.entries(sources).map(([source, joins]) => ({ source, joins })).sort((x, y) => y.joins - x.joins).slice(0, 12)

  return { from: months[0], to: months[months.length - 1], months: rows, totals, reasons: LEAVING_REASONS }
}
