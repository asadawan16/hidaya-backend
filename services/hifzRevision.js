import mongoose from 'mongoose'
import RevisionItem from '../models/RevisionItem.js'
import PermanentLesson from '../models/PermanentLesson.js'
import CurriculumItem from '../models/CurriculumItem.js'
import LessonSettings from '../models/LessonSettings.js'
import StudentLessonState from '../models/StudentLessonState.js'
import ClassSession from '../models/ClassSession.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'
import { surahFromLabel, surahName } from '../utils/surahLabels.js'
import { shiftDayOfSession } from '../utils/testDay.js'
import {
  DEFAULT_LADDER, applyGrade, newItem, override as overrideItem, overdueDays, isDue, revisionDebt, gradeOf, addDays,
} from '../utils/hifzLadder.js'

/**
 * Hifz revision schedule (Phase 2, D2) — the DB side of utils/hifzLadder.js.
 *
 * A student's memorised surahs come from approved Hifz permanent lessons
 * (production names them "Surah Yaseen", "Surah Al-Lail"…; the generic
 * "Hifz 5…32" items can't be placed and are skipped). The first time a
 * student's revision is opened their history is copied in with due dates
 * spread over the coming week, so nobody starts weeks "overdue". After that
 * a surah is added when its Hifz lesson is approved, and every lesson that
 * revises it (sabqi / manzil, or the runner's Hifz revision step) moves it
 * on the ladder.
 */

const today = () => currentShiftDate()
const dayOf = (d) => new Date(d).toISOString().slice(0, 10)
async function ladderOf() {
  const s = await LessonSettings.getSettings()
  return Array.isArray(s.ladder) && s.ladder.length ? s.ladder : DEFAULT_LADDER
}

let hifzCache = null
/** Hifz curriculum item id → surah number (0 = can't tell). Cached per process. */
async function hifzItemMap() {
  if (hifzCache && Date.now() - hifzCache.at < 10 * 60_000) return hifzCache.map
  const items = await CurriculumItem.find({ track: 'hifz' }).select('label meta').lean()
  const map = new Map(items.map(i => [String(i._id), surahFromLabel(i.label) || 0]))
  hifzCache = { at: Date.now(), map }
  return map
}
export function resetHifzCache() { hifzCache = null }

const markSeeded = (sid) => StudentLessonState.updateOne(
  { studentId: sid }, { $setOnInsert: { studentId: sid }, $set: { hifzSeededAt: new Date() } }, { upsert: true },
).catch(err => { if (err?.code !== 11000) throw err })

/**
 * Copy a student's approved Hifz surahs in ONCE, due over the coming week.
 * "Once" is recorded on StudentLessonState.hifzSeededAt, so a teacher who
 * removes the last surah doesn't get the whole history copied back in on the
 * next open. A student who already has items (from before the flag) is just
 * marked; one with nothing to copy yet stays unmarked so a later open retries.
 */
export async function ensureRevisionItems(studentId) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const state = await StudentLessonState.findOne({ studentId: sid }).select('hifzSeededAt').lean()
  if (state?.hifzSeededAt) return 0
  if (await RevisionItem.exists({ studentId: sid })) { await markSeeded(sid); return 0 }
  const map = await hifzItemMap()
  const ids = [...map.entries()].filter(([, n]) => n).map(([id]) => new mongoose.Types.ObjectId(id))
  if (!ids.length) return 0
  const done = await PermanentLesson.find({ studentId: sid, status: 'approved', curriculumItemId: { $in: ids } })
    .select('curriculumItemId completedDate approvedAt').sort({ completedDate: -1 }).lean()
  const bySurah = new Map()
  for (const p of done) {
    const n = map.get(String(p.curriculumItemId))
    if (n && !bySurah.has(n)) bySurah.set(n, p.completedDate || p.approvedAt)
  }
  if (!bySurah.size) return 0
  const t = today()
  const docs = [...bySurah.entries()].map(([n, when], k) => ({
    studentId: sid, unit: 'surah', n, rung: 0, strength: 0.7, source: 'seed',
    // The approval date, never later than today; due is spread over the coming
    // week so nobody starts overdue (and "back to the ladder" never goes back
    // before today — utils/hifzLadder.js#override).
    lastHeard: when ? [dayOf(when), t].sort()[0] : undefined,
    due: addDays(t, k % 7), // spread over a week
  }))
  try { await RevisionItem.insertMany(docs, { ordered: false }) } catch (err) { if (err?.code !== 11000 && !err?.writeErrors) throw err }
  await markSeeded(sid)
  return docs.length
}

/** A Hifz permanent lesson was approved → its surah joins the ladder. */
export async function addFromApproval(permanentLesson) {
  try {
    const n = (await hifzItemMap()).get(String(permanentLesson.curriculumItemId))
    if (!n) return null
    await ensureRevisionItems(permanentLesson.studentId)
    const t = today()
    const ladder = await ladderOf()
    return RevisionItem.findOneAndUpdate(
      { studentId: permanentLesson.studentId, unit: 'surah', n },
      { $setOnInsert: { ...newItem(t, ladder), source: 'permanent' } },
      { upsert: true, new: true },
    )
  } catch (err) {
    console.error('[hifz-revision] approval', err.message)
    return null
  }
}

const view = (r, t) => ({
  id: String(r._id), n: r.n, name: surahName(r.n), rung: r.rung, due: r.due, lastHeard: r.lastHeard || null,
  overdueDays: overdueDays(r, t), dueToday: isDue(r, t), strength: r.strength, override: r.override || '',
  lastGrade: r.lastGrade || '', timesHeard: r.timesHeard || 0,
})

/** Due (latest first) and upcoming (soonest first) for one student. */
export async function revisionView(studentId) {
  await ensureRevisionItems(studentId)
  const [items, ladder] = await Promise.all([RevisionItem.find({ studentId }).lean(), ladderOf()])
  const t = today()
  const due = items.filter(r => isDue(r, t)).sort((a, b) => overdueDays(b, t) - overdueDays(a, t) || a.n - b.n).map(r => view(r, t))
  const upcoming = items.filter(r => !isDue(r, t)).sort((a, b) => a.due.localeCompare(b.due) || a.n - b.n).map(r => view(r, t))
  return { today: t, ladder, debtDays: revisionDebt(items, t), due, upcoming, total: items.length }
}

/** Oldest overdue item in days — the needs-attention score's revision debt. */
export async function revisionDebtDays(studentId) {
  const items = await RevisionItem.find({ studentId }).select('due').lean()
  return revisionDebt(items, today())
}

/** The surahs a lesson revised, with a grade each. */
async function heardIn(entry) {
  const out = new Map()
  for (const h of entry.hifzRevision || []) if (h?.n) out.set(h.n, h.grade)
  const map = await hifzItemMap()
  for (const it of entry.items || []) {
    if (it.portion !== 'sabqi' && it.portion !== 'manzil') continue
    let n = 0
    if (it.ref?.kind === 'quran') n = it.ref.surah
    else if (it.curriculumItemId) n = map.get(String(it.curriculumItemId?._id || it.curriculumItemId)) || 0
    if (n && !out.has(n)) out.set(n, gradeOf(it.quality || entry.quality))
  }
  return out
}

/**
 * The shift-day a lesson belongs to — the same day as `currentShiftDate()`.
 * `entry.date` is the calendar day the class physically fell on, so a 01:00
 * class is stored on the next day; it belongs to the previous evening's shift
 * (before SHIFT_WRAP_HOUR). Never later than today.
 */
async function shiftDayOf(entry) {
  const t = today()
  if (!entry.date) return t
  let start = entry.classStart || ''
  if (!start && entry.sessionId) {
    const s = await ClassSession.findById(entry.sessionId?._id || entry.sessionId).select('scheduledStart').lean()
    start = s?.scheduledStart || ''
  }
  // Only a real 'HH:MM' moves the day ('' would read as midnight).
  const day = /^\d{1,2}:\d{2}/.test(start) ? shiftDayOfSession(dayOf(entry.date), start) : dayOf(entry.date)
  return day > t ? t : day
}

/**
 * Move the surahs a saved lesson revised on the ladder. A surah not on the
 * ladder yet joins it. Re-logging the same lesson doesn't step it twice.
 */
export async function hearRevision(entry) {
  try {
    const heard = await heardIn(entry)
    if (!heard.size) return 0
    await ensureRevisionItems(entry.studentId)
    const ladder = await ladderOf()
    const day = await shiftDayOf(entry)
    let moved = 0
    for (const [n, grade] of heard) {
      if (!['weak', 'pass', 'strong'].includes(grade)) continue
      let item = await RevisionItem.findOne({ studentId: entry.studentId, unit: 'surah', n })
      if (!item) item = new RevisionItem({ studentId: entry.studentId, unit: 'surah', n, source: 'lesson', ...newItem(day, ladder) })
      if (String(item.lastEntryId || '') === String(entry._id)) continue
      item.set({ ...applyGrade(item, grade, day, ladder), lastGrade: grade, lastEntryId: entry._id, overriddenBy: undefined })
      item.timesHeard = (item.timesHeard || 0) + 1
      await item.save()
      moved++
    }
    return moved
  } catch (err) {
    console.error('[hifz-revision] hear', err.message)
    return 0
  }
}

/** today | tomorrow | daily | ladder — the teacher's override. */
export async function setOverride(studentId, itemId, how, userId) {
  const item = await RevisionItem.findOne({ _id: itemId, studentId })
  if (!item) return null
  item.set({ ...overrideItem(item, how, today(), await ladderOf()), overriddenBy: userId })
  await item.save()
  return item
}

/** Add a surah by hand (memorised before the portal, or by another teacher). */
export async function addManual(studentId, n) {
  await ensureRevisionItems(studentId)
  const t = today()
  return RevisionItem.findOneAndUpdate(
    { studentId, unit: 'surah', n },
    { $setOnInsert: { ...newItem(t, await ladderOf()), due: t, source: 'manual' } },
    { upsert: true, new: true },
  )
}
