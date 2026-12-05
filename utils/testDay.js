/**
 * Monthly test day (Phase 2 D3) — the pure parts: which day it is, and who
 * tests whom. No database here, so the smoke can check every rule directly.
 *
 * The test is taken in the student's own class on that day: the test tutor
 * JOINS it (decided 2 Dec 2026), so a session's tutor never changes.
 */
import { SHIFT_WRAP_HOUR } from './shiftWindow.js'

const DAY_MS = 86400_000
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))

/** 'YYYY-MM-DD' + n days (UTC-anchored, so it never drifts with the server's zone). */
export function addDays(iso, n) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`)
  return new Date(d.getTime() + n * DAY_MS).toISOString().slice(0, 10)
}

export const weekdayOf = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00Z`).getUTCDay()

/**
 * The last working day of a month: not a Sunday (the weekly holiday, Q4) and
 * not in the academy's extra holidays. `month` is 1–12. Returns 'YYYY-MM-DD'.
 */
export function lastWorkingDay(year, month, holidays = []) {
  const off = new Set((holidays || []).filter(isDay))
  const last = new Date(Date.UTC(year, month, 0)) // day 0 of next month = last day of this one
  let day = last.toISOString().slice(0, 10)
  for (let i = 0; i < 31; i++) {
    if (weekdayOf(day) !== 0 && !off.has(day)) return day
    day = addDays(day, -1)
  }
  return null // a whole month of holidays
}

/**
 * Why a day can't be the test day: 'bad_date' (not a real date), 'sunday',
 * 'holiday' (in Lesson settings) — or '' when it can.
 */
export function offDayReason(iso, holidays = []) {
  // '2026-02-30' rolls over to 2 March and '…-32' is no date at all.
  if (!isDay(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) || addDays(iso, 0) !== iso) return 'bad_date'
  if (weekdayOf(iso) === 0) return 'sunday'
  if ((holidays || []).includes(iso)) return 'holiday'
  return ''
}

/**
 * 'HH:MM' → minutes into the shift. A shift runs 8 PM → 7 AM, labelled by the
 * day it starts, so a 1 AM class comes AFTER a 9 PM one: times before the
 * 7 AM wrap count from the next midnight.
 */
export function shiftMinutes(hhmm) {
  const [h, m] = String(hhmm || '').split(':').map(Number)
  if (!Number.isFinite(h)) return null
  const min = h * 60 + (Number.isFinite(m) ? m : 0)
  return h < SHIFT_WRAP_HOUR ? min + 1440 : min
}

/** 'HH:MM' + minutes → 'HH:MM' (wraps past midnight). */
export function endTime(start, durationMinutes = 30) {
  const [h, m] = String(start).split(':').map(Number)
  const t = ((h * 60 + (m || 0) + (Number(durationMinutes) || 30)) % 1440 + 1440) % 1440
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

/** [start, end) in shift minutes for a class. */
export function rangeOf(start, end) {
  const s = shiftMinutes(start)
  let e = shiftMinutes(end)
  if (s == null) return null
  if (e == null || e <= s) e = s + 30
  return [s, e]
}

const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1]

/**
 * Who tests whom. Each row is one student's class on the day:
 *   { key, regularTutorId, start, end, testTutorId?, manual? }
 * `tutors` are the people who can test: { id, busy: [[from, to], …] } with
 * `busy` their own classes that day in shift minutes.
 *
 * Rules: never the student's own tutor; never while the test tutor teaches a
 * class of their own; never two tests at once; spread the load (the fewest
 * tests so far goes first). Rows changed by hand (`manual` with a tutor) are
 * kept as they are and count towards that tutor's load and time. Returns a
 * Map key → tutor id, or null when nobody is free.
 */
export function assignTesters(rows, tutors) {
  const byId = new Map(tutors.map(t => [String(t.id), { id: String(t.id), busy: (t.busy || []).slice(), load: 0 }]))
  const out = new Map()

  for (const r of rows) {
    if (!r.manual || !r.testTutorId) continue
    const t = byId.get(String(r.testTutorId))
    const span = rangeOf(r.start, r.end)
    if (t && span) { t.busy.push(span); t.load++ }
    out.set(r.key, String(r.testTutorId))
  }

  // Earliest classes first, then the ones with the fewest free tutors, so a
  // crowded hour isn't left with nobody.
  const open = rows.filter(r => !out.has(r.key))
    .map(r => ({ r, span: rangeOf(r.start, r.end) }))
    .filter(x => x.span)
  const freeFor = (x) => [...byId.values()].filter(t => t.id !== String(x.r.regularTutorId) && !t.busy.some(b => overlaps(b, x.span)))
  open.sort((a, b) => freeFor(a).length - freeFor(b).length || a.span[0] - b.span[0])

  for (const x of open) {
    const pick = freeFor(x).sort((a, b) => a.load - b.load || a.id.localeCompare(b.id))[0]
    if (!pick) { out.set(x.r.key, null); continue }
    pick.busy.push(x.span)
    pick.load++
    out.set(x.r.key, pick.id)
  }
  for (const r of rows) if (!out.has(r.key)) out.set(r.key, null)
  return out
}

/**
 * Why a hand-picked test tutor can't take a row — or '' when they can.
 * `busy` = that tutor's own classes; `tests` = their other tests that day;
 * `onLeave` = approved leave that day.
 */
export function clashFor(row, tutorId, { busy = [], tests = [], onLeave = false } = {}) {
  if (String(tutorId) === String(row.regularTutorId)) return 'own_tutor'
  if (onLeave) return 'on_leave'
  const span = rangeOf(row.start, row.end)
  if (!span) return ''
  if (busy.some(b => overlaps(b, span))) return 'teaching'
  if (tests.some(b => overlaps(b, span))) return 'testing'
  return ''
}

/** The shift-day a session belongs to: a class before 7 AM is the previous day's. */
export function shiftDayOfSession(dateStr, scheduledStart) {
  // No start time = no shift to move into (Number('') would read as midnight).
  const m = /^(\d{1,2}):\d{2}/.exec(String(scheduledStart || ''))
  const h = m ? Number(m[1]) : NaN
  return Number.isFinite(h) && h < SHIFT_WRAP_HOUR ? addDays(dateStr, -1) : String(dateStr).slice(0, 10)
}
