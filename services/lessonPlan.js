import mongoose from 'mongoose'
import StudentLessonState from '../models/StudentLessonState.js'
import LessonEntry, { WEAK_QUALITY, LESSON_SUBJECTS } from '../models/LessonEntry.js'
import PortionRevision from '../models/PortionRevision.js'
import LessonPlanRequest from '../models/LessonPlanRequest.js'
import LessonSettings from '../models/LessonSettings.js'
import Student from '../models/Student.js'
import ClassSlot from '../models/ClassSlot.js'
import Role from '../models/Role.js'
import User from '../models/User.js'
import { SURAH_AYAHS, SURAH_NAMES, isAyah, ayahIndex } from '../utils/quranIndex.js'
import { QAIDA_LESSONS, qaidaLesson } from '../utils/qaidaIndex.js'
import { DEFAULT_LADDER, addDays } from '../utils/hifzLadder.js'
import { currentShiftDate } from '../controllers/portalScheduleController.js'
import { createNotification } from '../controllers/portalNotificationController.js'

/**
 * The lesson setup (Dec 2026 client feedback). On a student's first class the
 * tutor sets, per reading subject (Qaida, Nazra, Hifz), how much is read per
 * lesson (Qaida lines, Quran ayahs) and where the student starts. From then on
 * every lesson STARTS here — after the furthest the student has read, or the
 * same portion again when it was graded Not good / Not learnt or marked
 * "Repeat next class". The amount is only the usual one (the pre-filled end and
 * the forecast's pace): the tutor reads on as far as the student can and marks
 * where it ended. It changes through `lesson.plan` holders (directly, or by
 * approving a tutor's request).
 *
 * Revision for every student: the last three lessons are read again in each
 * class, and older Nazra/Qaida portions come back on the ladder
 * (PortionRevision). Hifz keeps its surah ladder (services/hifzRevision.js).
 *
 * Kalimas, duas, namaz and Islamic studies are not part of the setup.
 */

export class PlanError extends Error {
  constructor(message, status = 400, code = '') { super(message); this.status = status; this.code = code }
}

export const SUBJECTS = LESSON_SUBJECTS // ['qaida', 'nazra', 'hifz']
export const ORDERS = ['mushaf', 'amma_first', 'reverse_surahs']
export const SUBJECT_LABEL = { qaida: 'Qaida', nazra: 'Nazra', hifz: 'Hifz' }
export const unitOf = (subject) => (subject === 'qaida' ? 'lines' : 'ayahs')
const MAX_PER_LESSON = { qaida: 30, nazra: 60, hifz: 40 }
const DEFAULT_ORDER = { nazra: 'mushaf', hifz: 'reverse_surahs' }
const RECENT = 3          // the last lessons read again every class
const OLDER_PER_CLASS = 2 // older portions due per class
const START_RUNG = 3      // a finished portion first comes back after ladder[3] days (7)

const int = (v) => { const n = Number(v); return Number.isInteger(n) ? n : null }
const surahName = (n) => SURAH_NAMES[n - 1]?.[1] || `Surah ${n}`
const today = () => currentShiftDate()

// ── The reading order (pure) ───────────────────────────────────────────────

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const SEQ = {
  mushaf: range(1, 114),
  amma_first: [...range(78, 114), ...range(1, 77)],
  reverse_surahs: range(1, 114).reverse(),
}

/** The ayah after surah:ayah in this order (ayahs always run forward inside a surah); null at the end. */
export function nextInOrder(order, surah, ayah) {
  if (!isAyah(surah, ayah)) return null
  if (ayah < SURAH_AYAHS[surah - 1]) return { surah, ayah: ayah + 1 }
  const seq = SEQ[order] || SEQ.mushaf
  const next = seq[seq.indexOf(surah) + 1]
  return next ? { surah: next, ayah: 1 } : null
}

/** The Qaida line after lesson/page/line; null after the last line. */
export function nextQaidaLine(pos) {
  const lesson = qaidaLesson(pos?.lesson)
  if (!lesson) return null
  const page = lesson.pages[(pos.page || 1) - 1]
  if (page && (pos.line || 0) < page.length) return { lesson: lesson.n, page: pos.page || 1, line: (pos.line || 0) + 1 }
  if ((pos.page || 1) < lesson.pages.length) return { lesson: lesson.n, page: (pos.page || 1) + 1, line: 1 }
  const nextLesson = QAIDA_LESSONS.find(l => l.n > lesson.n)
  return nextLesson ? { lesson: nextLesson.n, page: 1, line: 1 } : null
}

/**
 * `count` ayahs from `start` in this order. Nazra may run on into the next
 * surah when it follows in the mushaf; Hifz (and any surah whose next one is
 * not the following surah) stops at the surah's end.
 */
export function quranPortion(subject, order, start, count) {
  if (!start || !isAyah(start.surah, start.ayah)) return null
  let s = start.surah, a = start.ayah
  const seq = SEQ[order] || SEQ.mushaf
  for (let n = 1; n < count; n++) {
    if (a < SURAH_AYAHS[s - 1]) { a++; continue }
    const next = seq[seq.indexOf(s) + 1]
    if (subject !== 'nazra' || next !== s + 1) break
    s = next; a = 1
  }
  const ref = { kind: 'quran', surah: start.surah, ayahFrom: start.ayah, ayahTo: a }
  if (s !== start.surah) ref.surahTo = s
  return ref
}

/** `count` lines of one Qaida page from `start` (a lesson never runs onto the next page). */
export function qaidaPortion(start, count) {
  const lesson = qaidaLesson(start?.lesson)
  const lines = lesson?.pages[(start.page || 1) - 1]
  if (!lines) return null
  const from = Math.min(lines.length, Math.max(1, start.line || 1))
  return { kind: 'qaida', qaidaLesson: lesson.n, qaidaPage: start.page || 1, lineFrom: from, lineTo: Math.min(lines.length, from + count - 1) }
}

/** How far along the reading order a position is (bigger = further); -1 if unknown. */
export function positionRank(subject, order, pos) {
  if (!pos) return -1
  if (subject === 'qaida') {
    const i = QAIDA_LESSONS.findIndex(l => l.n === pos.lesson)
    return i < 0 ? -1 : i * 1e6 + (pos.page || 1) * 1e3 + (pos.line || 0)
  }
  const i = (SEQ[order] || SEQ.mushaf).indexOf(pos.surah)
  return i < 0 ? -1 : i * 1e3 + (pos.ayah || 0)
}

/** Where a portion ends, as a position. */
export function endOf(ref) {
  if (ref?.kind === 'quran') return { surah: ref.surahTo || ref.surah, ayah: ref.ayahTo || ref.ayahFrom }
  if (ref?.kind === 'qaida') return { lesson: ref.qaidaLesson, page: ref.qaidaPage, line: ref.lineTo || ref.lineFrom }
  return null
}

/** One key per portion, so the same stretch read twice is one ladder item. */
export function portionKey(ref) {
  if (ref?.kind === 'quran') return `q:${ref.surah}:${ref.ayahFrom}-${ref.surahTo || ref.surah}:${ref.ayahTo || ref.ayahFrom}`
  if (ref?.kind === 'qaida') return `k:${ref.qaidaLesson}:${ref.qaidaPage}:${ref.lineFrom}-${ref.lineTo || ref.lineFrom}`
  return ''
}

export function portionLabel(ref) {
  if (ref?.kind === 'quran') {
    const s = ref.surah, e = ref.surahTo || ref.surah, a = ref.ayahFrom, b = ref.ayahTo || ref.ayahFrom
    return e !== s ? `${surahName(s)} ${a} to ${surahName(e)} ${b}` : `${surahName(s)} ${a}${b !== a ? ` to ${b}` : ''}`
  }
  if (ref?.kind === 'qaida') {
    const l = qaidaLesson(ref.qaidaLesson)
    const lines = ref.lineTo && ref.lineTo !== ref.lineFrom ? `lines ${ref.lineFrom} to ${ref.lineTo}` : `line ${ref.lineFrom}`
    return `Qaida lesson ${ref.qaidaLesson}${l ? ` (${l.title})` : ''}, page ${ref.qaidaPage}, ${lines}`
  }
  return ''
}

/** Which reading subject a saved lesson item belongs to. */
export function subjectOfItem(it) {
  if (it?.subject) return it.subject
  if (it?.ref?.kind === 'qaida') return 'qaida'
  if (it?.ref?.kind === 'quran') return it.portion === 'new' ? 'hifz' : 'nazra'
  return ''
}

// The Mongo match for one subject's items (older rows carry no `subject`).
export function subjectMatch(subject) {
  if (subject === 'qaida') return { 'ref.kind': 'qaida' }
  if (subject === 'hifz') return { 'ref.kind': 'quran', $or: [{ subject: 'hifz' }, { subject: { $in: [null, ''] }, portion: 'new' }] }
  return { 'ref.kind': 'quran', $or: [{ subject: 'nazra' }, { subject: { $in: [null, ''] }, portion: { $ne: 'new' } }] }
}

// The subject's lesson portion in a class: not Hifz sabqi/manzil, not a revise item.
const lessonItemMatch = (subject) => ({ ...subjectMatch(subject), fromRevise: { $ne: true }, portion: { $nin: ['sabqi', 'manzil'] } })
const isLessonItem = (it, subject) => subjectOfItem(it) === subject && !it.fromRevise && !['sabqi', 'manzil'].includes(it.portion)

// ── Reading the student's place ────────────────────────────────────────────

async function lessonEntries(studentId, subject, { since, limit = 12, newOnly = false } = {}) {
  const match = lessonItemMatch(subject)
  if (newOnly) match.repeat = { $ne: true }
  const q = { studentId, schemaVersion: 2, kind: { $ne: 'revision' }, items: { $elemMatch: match } }
  if (since) q.createdAt = { $gte: since }
  return LessonEntry.find(q).sort({ date: -1, createdAt: -1 }).limit(limit).select('date createdAt items').lean()
}

/**
 * The next lesson for one subject of the setup:
 *   { subject, ref, label, perLesson, unit, repeat, reason, done }
 * `repeat` = the same portion again (reason not_learnt | not_good | repeat_next).
 */
export async function plannedFor(studentId, subject, p) {
  const base = { subject, perLesson: p.perLesson, unit: unitOf(subject), order: p.order || DEFAULT_ORDER[subject] || '', repeat: false, reason: '', done: false }
  const recent = await lessonEntries(studentId, subject, { since: p.startAt, limit: 1 })
  const lastItem = recent[0] ? [...recent[0].items].reverse().find(it => isLessonItem(it, subject) && it.ref) : null
  if (lastItem && (WEAK_QUALITY.includes(lastItem.quality) || lastItem.repeatNext)) {
    const ref = cleanRef(lastItem.ref)
    const reason = lastItem.repeatNext ? 'repeat_next' : lastItem.quality
    return { ...base, ref, label: portionLabel(ref), repeat: true, reason }
  }
  // Where the student is (Dec 2026, client): the furthest any lesson has
  // reached since the setup. The tutor teaches as much as the student can, so
  // lessons only go forward: a shorter or earlier portion logged later never
  // moves the place back, and a repeat moves it only if it was read further.
  const fresh = await lessonEntries(studentId, subject, { since: p.startAt, limit: 12 })
  let furthest = null, best = -1
  for (const e of fresh) {
    for (const it of e.items) {
      if (!isLessonItem(it, subject) || !it.ref) continue
      const end = endOf(it.ref)
      const rank = positionRank(subject, base.order, end)
      if (rank > best) { best = rank; furthest = end }
    }
  }
  let start
  if (furthest) {
    start = subject === 'qaida' ? nextQaidaLine(furthest) : nextInOrder(base.order, furthest.surah, furthest.ayah)
  } else {
    start = p.start
  }
  if (!start || (subject === 'qaida' ? !start.lesson : !start.surah)) return { ...base, done: Boolean(furthest), ref: null, label: '' }
  const ref = subject === 'qaida' ? qaidaPortion(start, p.perLesson) : quranPortion(subject, base.order, start, p.perLesson)
  return { ...base, ref, label: portionLabel(ref), done: !ref }
}

const cleanRef = (r) => {
  const o = r?.toObject ? r.toObject() : { ...r }
  for (const k of Object.keys(o)) if (o[k] == null) delete o[k]
  return o
}

/** The setup as the browser sees it. */
export function planView(state) {
  const plan = state?.plan || {}
  const out = { setup: Boolean(plan.setupAt), setupAt: plan.setupAt || null, subjects: {} }
  for (const s of SUBJECTS) {
    const p = plan[s] || {}
    out.subjects[s] = {
      on: Boolean(p.on), perLesson: p.perLesson || null, unit: unitOf(s),
      start: p.start && (p.start.lesson || p.start.surah) ? cleanRef(p.start) : null,
      order: s === 'qaida' ? null : (p.order || DEFAULT_ORDER[s]),
      startAt: p.startAt || null, updatedAt: p.updatedAt || null,
    }
  }
  return out
}

/** Today's planned lessons for every subject switched on. */
export async function plannedLessons(studentId, state) {
  const plan = state?.plan
  if (!plan?.setupAt) return []
  const out = []
  for (const s of SUBJECTS) {
    const p = plan[s]
    if (!p?.on || !p.perLesson) continue
    out.push(await plannedFor(studentId, s, p))
  }
  return out
}

/** Where each subject's next lesson starts (the repeat portion's start when one is due), for the office's form. */
export async function currentPlaces(studentId, state) {
  const out = {}
  for (const p of await plannedLessons(studentId, state)) {
    const r = p.ref
    if (!r) continue
    out[p.subject] = r.kind === 'qaida' ? { lesson: r.qaidaLesson, page: r.qaidaPage, line: r.lineFrom } : { surah: r.surah, ayah: r.ayahFrom }
  }
  return out
}

// ── Revision: the last three lessons + the older-portion ladder ────────────

async function ladderOf() {
  const s = await LessonSettings.getSettings()
  return Array.isArray(s.ladder) && s.ladder.length ? s.ladder : DEFAULT_LADDER
}

/**
 * What the class reads again, per subject switched on (or every subject the
 * student has lessons in, before the setup):
 *   [{ subject, recent: [{ key, ref, label }], older: [{ key, ref, label, due, rung, overdue }] }]
 */
export async function revisionFor(studentId, state, { planned = [] } = {}) {
  const plan = state?.plan
  const subjects = plan?.setupAt ? SUBJECTS.filter(s => plan[s]?.on) : SUBJECTS
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const day = today()
  const out = []
  for (const subject of subjects) {
    const entries = await lessonEntries(sid, subject, { limit: 10, newOnly: true })
    const repeating = planned.find(x => x.subject === subject && x.repeat)
    const skip = new Set(repeating?.ref ? [portionKey(repeating.ref)] : [])
    const recent = []
    for (const e of entries) {
      for (const it of [...e.items].reverse()) {
        if (!isLessonItem(it, subject) || it.repeat || !it.ref) continue
        const key = portionKey(it.ref)
        if (!key || skip.has(key) || recent.some(r => r.key === key)) continue
        recent.push({ key, ref: cleanRef(it.ref), label: portionLabel(it.ref) })
      }
      if (recent.length >= RECENT) break
    }
    recent.length = Math.min(recent.length, RECENT)
    let older = []
    if (subject !== 'hifz') {
      const exclude = [...skip, ...recent.map(r => r.key)]
      const due = await PortionRevision.find({ studentId: sid, subject, graduatedAt: null, due: { $lte: day }, key: { $nin: exclude } })
        .sort({ due: 1 }).limit(OLDER_PER_CLASS).lean()
      older = due.map(d => ({ key: d.key, ref: d.ref, label: portionLabel(d.ref), due: d.due, rung: d.rung, overdue: d.due < day }))
    }
    if (recent.length || older.length) out.push({ subject, recent: recent.slice().reverse(), older })
  }
  return out
}

/** Older portions still on the ladder (the student record / the forecast's risk). */
export async function ladderView(studentId) {
  const day = today()
  const items = await PortionRevision.find({ studentId, graduatedAt: null }).sort({ due: 1 }).limit(200).lean()
  return {
    due: items.filter(i => i.due <= day).length,
    overdueDays: items.reduce((m, i) => Math.max(m, i.due < day ? Math.round((Date.parse(day) - Date.parse(i.due)) / 86400_000) : 0), 0),
    total: items.length,
  }
}

/**
 * After a lesson is saved: new portions join the ladder, and the revision the
 * class graded moves (re-logging the same lesson never steps an item twice).
 */
export async function afterPlanLessonSaved(entry) {
  if (entry.schemaVersion !== 2) return
  const ladder = await ladderOf()
  const day = today()
  const studentId = entry.studentId
  const start = Math.min(START_RUNG, ladder.length - 1)
  for (const it of entry.items || []) {
    const subject = subjectOfItem(it)
    if (!['qaida', 'nazra'].includes(subject) || !it.ref || it.fromRevise || ['sabqi', 'manzil'].includes(it.portion)) continue
    // Read again next class: it joins once it is learnt (a learnt repeat joins too).
    if (WEAK_QUALITY.includes(it.quality) || it.repeatNext) continue
    const key = portionKey(it.ref)
    if (!key) continue
    await PortionRevision.updateOne(
      { studentId, key },
      { $setOnInsert: { studentId, key, subject, ref: cleanRef(it.ref), rung: start, due: addDays(day, ladder[start]), sourceEntryId: entry._id } },
      { upsert: true },
    ).catch(err => { if (err?.code !== 11000) throw err })
  }
  for (const g of entry.portionRevision || []) {
    if (!g?.key || !['weak', 'pass', 'strong'].includes(g.grade)) continue
    const item = await PortionRevision.findOne({ studentId, key: g.key })
    if (!item || String(item.lastEntryId || '') === String(entry._id)) continue
    const top = ladder.length - 1
    if (g.grade === 'weak') { item.rung = 0; item.graduatedAt = undefined }
    else if (g.grade === 'strong') {
      if (item.rung >= top) item.graduatedAt = new Date()
      else item.rung += 1
    }
    item.due = addDays(day, ladder[Math.min(item.rung, top)])
    item.lastHeard = day
    item.timesHeard += 1
    item.lastGrade = g.grade
    item.lastEntryId = entry._id
    await item.save()
  }
}

// ── Setting the plan ───────────────────────────────────────────────────────

/**
 * What the setup form opens with: the subjects the student studies and, where
 * the lessons say so, the amount per lesson and the next place. Old lessons
 * were typed by hand ("2:211-2:221", "para 6, 5:14 - 5:28"), so their ayah
 * pairs are read loosely; the tutor checks everything before saving.
 */
export async function suggestPlan(studentId) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const [student, state, slots, entries] = await Promise.all([
    Student.findById(sid).select('courseLabels').lean(),
    StudentLessonState.findOne({ studentId: sid }).lean(),
    ClassSlot.find({ studentId: sid, active: true }).select('track tracks').lean(),
    LessonEntry.find({ studentId: sid }).sort({ date: -1, createdAt: -1 }).limit(40)
      .populate('items.curriculumItemId', 'track').select('date items customText').lean(),
  ])
  const labels = new Set([...(student?.courseLabels || []), ...slots.flatMap(s => [s.track, ...(s.tracks || [])])].filter(Boolean))
  const quranSizes = [], qaidaSizes = []
  let quranEnd = null, sawQaida = false, sawQuran = false
  for (const e of entries) {
    for (const it of e.items || []) {
      const track = it.curriculumItemId?.track || (it.ref?.kind === 'qaida' ? 'qaida' : it.ref?.kind === 'quran' ? 'quran' : '')
      if (track === 'qaida') {
        sawQaida = true
        const a = it.ref?.lineFrom || it.fromLine, b = it.ref?.lineTo || it.toLine
        if (a && b && b >= a && b - a < 30) qaidaSizes.push(b - a + 1)
      } else if (track === 'quran') {
        sawQuran = true
        const r = it.ref?.kind === 'quran' ? it.ref : parseAyahText(it.ayah)
        if (!r) continue
        const n = ayahIndex(r.surahTo || r.surah, r.ayahTo || r.ayahFrom) - ayahIndex(r.surah, r.ayahFrom) + 1
        if (n > 0 && n <= 60) quranSizes.push(n)
        if (!quranEnd) quranEnd = endOf(r)
      }
    }
    if (/qaida/i.test(e.customText || '')) sawQaida = true
  }
  const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
  const hasHifz = labels.has('hifz')
  const nazraStart = state?.quran?.surah ? nextInOrder('mushaf', state.quran.surah, state.quran.ayah) : quranEnd ? nextInOrder('mushaf', quranEnd.surah, quranEnd.ayah) : null
  const qaidaStart = state?.qaida?.lesson ? nextQaidaLine(state.qaida) : null
  return {
    subjects: {
      qaida: { on: labels.has('qaida') || (sawQaida && !sawQuran), perLesson: median(qaidaSizes) || 3, start: qaidaStart, unit: 'lines' },
      nazra: { on: labels.has('nazra') || (sawQuran && !hasHifz), perLesson: median(quranSizes) || 5, start: nazraStart, order: 'mushaf', unit: 'ayahs' },
      hifz: { on: hasHifz, perLesson: 3, start: state?.hifz?.surah ? nextInOrder('reverse_surahs', state.hifz.surah, state.hifz.ayah) : null, order: 'reverse_surahs', unit: 'ayahs' },
    },
    lastLessons: entries.slice(0, 3).map(e => ({ date: e.date, text: ((e.items || []).map(i => i.ayah || [i.fromUnit, i.toUnit].filter(Boolean).join(' to ')).filter(Boolean).join(', ') || e.customText || '').replace(/\s*[–—]\s*/g, ' to ') })),
  }
}

/** "2:211-2:221", "para 6, 5:14 - 5:28", "48:1  48:29", "33:27" → a Quran ref (the last range typed), or null. */
export function parseAyahText(text) {
  const pairs = [...String(text || '').matchAll(/(\d{1,3})\s*:\s*(\d{1,3})/g)].map(m => ({ surah: Number(m[1]), ayah: Number(m[2]) }))
    .filter(p => isAyah(p.surah, p.ayah))
  if (!pairs.length) return null
  const a = pairs.length >= 2 ? pairs[pairs.length - 2] : pairs[0]
  const b = pairs[pairs.length - 1]
  if (ayahIndex(b.surah, b.ayah) < ayahIndex(a.surah, a.ayah)) return { kind: 'quran', surah: b.surah, ayahFrom: b.ayah, ayahTo: b.ayah }
  const ref = { kind: 'quran', surah: a.surah, ayahFrom: a.ayah, ayahTo: b.ayah }
  if (b.surah !== a.surah) ref.surahTo = b.surah
  return ref
}

function cleanSubject(s, body = {}) {
  const on = body.on === true
  const out = { on }
  if (!on) return out
  const per = int(body.perLesson)
  if (!per || per < 1 || per > MAX_PER_LESSON[s]) throw new PlanError(`${SUBJECT_LABEL[s]}: how many ${unitOf(s)} per lesson? (1 to ${MAX_PER_LESSON[s]})`)
  out.perLesson = per
  const st = body.start || {}
  if (s === 'qaida') {
    const lesson = qaidaLesson(st.lesson)
    if (!lesson) throw new PlanError('Qaida: pick the lesson the student continues from')
    const page = int(st.page) || 1
    const lines = lesson.pages[page - 1]
    if (!lines) throw new PlanError(`Qaida lesson ${lesson.n} has no page ${page}`)
    const line = int(st.line) || 1
    if (line < 1 || line > lines.length) throw new PlanError(`Qaida lesson ${lesson.n}, page ${page} has ${lines.length} lines`)
    out.start = { lesson: lesson.n, page, line }
  } else {
    const surah = int(st.surah), ayah = int(st.ayah) || 1
    if (!isAyah(surah, ayah)) throw new PlanError(`${SUBJECT_LABEL[s]}: pick the surah and ayah the student continues from`)
    out.start = { surah, ayah }
    out.order = ORDERS.includes(body.order) ? body.order : DEFAULT_ORDER[s]
  }
  return out
}

const sameStart = (a, b) => JSON.stringify(a || null) === JSON.stringify(b ? cleanRef(b) : null)

// "Count lessons from" (Dec 2026, client): a shift day, 'YYYY-MM-DD'. The
// shift that carries that label starts at 7 AM PKT (02:00 UTC) on that date,
// so every class of the shift counts. Up to 90 days ahead (a future date
// keeps the student on the start until then).
function countFrom(value) {
  if (value == null || value === '') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value))
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 2)) : null
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw new PlanError('Pick a valid date to count lessons from')
  if (d < new Date('2025-01-01T00:00:00Z') || d > new Date(Date.now() + 90 * 864e5)) throw new PlanError('The date to count lessons from is too far back or too far ahead')
  return d
}

/**
 * Save the setup. The first time (no setup yet) any lesson logger may do it —
 * the tutor in the first class. After that only `lesson.plan` holders.
 * A subject whose starting point changes starts counting from now, or from
 * `body.from` (a shift date, `lesson.plan` only): lessons saved from that
 * day on move the student on from the start; older ones are ignored.
 */
export async function savePlan(studentId, body = {}, { userId, canManage = false } = {}) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  if (!(await Student.exists({ _id: sid }))) throw new PlanError('Student not found', 404)
  const state = await StudentLessonState.findOne({ studentId: sid }).lean()
  if (state?.plan?.setupAt && !canManage) throw new PlanError('This student is already set up. Ask the office to change it.', 403, 'already_setup')
  const from = canManage ? countFrom(body.from) : null
  const now = new Date()
  const set = {}
  let anyOn = false
  for (const s of SUBJECTS) {
    const clean = cleanSubject(s, body.subjects?.[s])
    const old = state?.plan?.[s] || {}
    if (clean.on) anyOn = true
    const changedStart = clean.on && (!old.on || !sameStart(clean.start, old.start))
    const row = { ...clean, updatedAt: now }
    if (userId) row.updatedBy = userId
    if (clean.on) row.startAt = from || (changedStart ? now : old.startAt || now)
    set[`plan.${s}`] = row
  }
  if (!anyOn && body.none !== true) throw new PlanError('Switch on at least one subject (or tick "No reading lessons")')
  if (!state?.plan?.setupAt) { set['plan.setupAt'] = now; if (userId) set['plan.setupBy'] = userId }
  const doc = await StudentLessonState.findOneAndUpdate({ studentId: sid }, { $setOnInsert: { studentId: sid }, $set: set }, { upsert: true, new: true }).lean()
  return planView(doc)
}

/** Clear the setup: the next class asks for it again. Lessons already saved stay. */
export async function resetPlan(studentId) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  await StudentLessonState.updateOne({ studentId: sid }, { $unset: { plan: 1 } })
  await LessonPlanRequest.updateMany({ studentId: sid, status: 'pending' }, { $set: { status: 'cancelled', decidedAt: new Date(), note: 'Setup was reset' } })
  return planView(null)
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Every active student's setup, for the office's Lesson setup page (Dec 2026,
 * client: "one page with every student's lesson"). Filters: `q` (name or roll
 * number), `tutorId` (students with an active slot with that tutor), `status`
 * (`set` | `not_set`). Each row on the page carries where the student is now
 * (the next lesson per subject) and their last lesson on record.
 */
export async function listPlans({ q = '', tutorId = '', status = 'all', page = 1, limit = 25 } = {}) {
  const match = { status: 'active' }
  const text = String(q || '').trim().slice(0, 80)
  if (text) match.$or = [{ name: new RegExp(escapeRe(text), 'i') }, { rollNo: new RegExp(`^${escapeRe(text)}`, 'i') }]
  if (tutorId) {
    if (!mongoose.isValidObjectId(String(tutorId))) throw new PlanError('Unknown tutor')
    match._id = { $in: await ClassSlot.distinct('studentId', { tutorId: new mongoose.Types.ObjectId(String(tutorId)), active: true }) }
  }
  const students = await Student.find(match).select('name rollNo').collation({ locale: 'en' }).sort({ name: 1 }).lean()
  const states = await StudentLessonState.find({ studentId: { $in: students.map(s => s._id) } }).select('studentId plan').lean()
  const stateOf = new Map(states.map(s => [String(s.studentId), s]))
  const isSet = (s) => Boolean(stateOf.get(String(s._id))?.plan?.setupAt)
  const counts = { all: students.length, set: students.filter(isSet).length }
  counts.not_set = counts.all - counts.set
  const pool = status === 'set' ? students.filter(isSet) : status === 'not_set' ? students.filter(s => !isSet(s)) : students
  const per = Math.min(Math.max(int(limit) || 25, 1), 50)
  const pages = Math.max(1, Math.ceil(pool.length / per))
  const pg = Math.min(Math.max(int(page) || 1, 1), pages)
  const rows = pool.slice((pg - 1) * per, pg * per)
  const ids = rows.map(r => r._id)

  const [slots, lastEntries] = await Promise.all([
    ClassSlot.find({ studentId: { $in: ids }, active: true }).select('studentId tutorId').populate('tutorId', 'tutorId name').lean(),
    LessonEntry.aggregate([
      { $match: { studentId: { $in: ids } } },
      { $sort: { date: -1, createdAt: -1 } },
      { $group: { _id: '$studentId', date: { $first: '$date' }, items: { $first: '$items' }, customText: { $first: '$customText' } } },
    ]),
  ])
  const tutorsOf = new Map()
  for (const s of slots) {
    if (!s.tutorId) continue
    const list = tutorsOf.get(String(s.studentId)) || []
    if (!list.some(t => t.id === String(s.tutorId._id))) list.push({ id: String(s.tutorId._id), tutorId: s.tutorId.tutorId || '', name: s.tutorId.name || '' })
    tutorsOf.set(String(s.studentId), list)
  }
  const lastOf = new Map(lastEntries.map(e => [String(e._id), {
    date: e.date,
    text: ((e.items || []).map(i => portionLabel(i.ref) || i.ayah || [i.fromUnit, i.toUnit].filter(Boolean).join(' to ')).filter(Boolean).join(', ') || e.customText || '').replace(/\s*[–—]\s*/g, ' to '),
  }]))

  const out = []
  for (const s of rows) {
    const state = stateOf.get(String(s._id))
    const view = planView(state)
    const next = {}
    for (const p of state?.plan?.setupAt ? await plannedLessons(s._id, state) : []) {
      next[p.subject] = { label: p.label, repeat: p.repeat, reason: p.reason, done: p.done }
    }
    out.push({
      id: String(s._id), name: s.name, rollNo: s.rollNo || '',
      tutors: tutorsOf.get(String(s._id)) || [],
      plan: view, next, lastLesson: lastOf.get(String(s._id)) || null,
    })
  }
  return { rows: out, page: pg, pages, total: pool.length, counts }
}

export async function needsSetup(studentId) {
  const state = await StudentLessonState.findOne({ studentId }).select('plan.setupAt').lean()
  return !state?.plan?.setupAt
}

// ── Requests to change the amount per lesson ───────────────────────────────

async function planHolders() {
  const roles = await Role.find({ permissions: 'lesson.plan' }).select('_id').lean()
  if (!roles.length) return []
  return User.find({ roles: { $in: roles.map(r => r._id) }, status: 'active' }).select('_id').lean()
}

const requestView = (r) => ({
  id: String(r._id), studentId: String(r.studentId?._id || r.studentId), studentName: r.studentId?.name || '', rollNo: r.studentId?.rollNo || '',
  subject: r.subject, unit: unitOf(r.subject), from: r.from ?? null, to: r.to, reason: r.reason || '', status: r.status,
  requestedBy: r.requestedBy?.displayName || r.requestedBy?.email || '', requestedAt: r.createdAt,
  decidedBy: r.decidedBy?.displayName || r.decidedBy?.email || '', decidedAt: r.decidedAt || null, note: r.note || '',
})

export async function listRequests({ status = 'pending', studentId } = {}) {
  const q = {}
  if (status && status !== 'all') q.status = status
  if (studentId) q.studentId = studentId
  const rows = await LessonPlanRequest.find(q).sort({ createdAt: -1 }).limit(200)
    .populate('studentId', 'name rollNo').populate('requestedBy', 'displayName email').populate('decidedBy', 'displayName email').lean()
  return rows.map(requestView)
}

export async function createRequest(studentId, body = {}, { userId, userName = '', tutorId } = {}) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const subject = body.subject
  if (!SUBJECTS.includes(subject)) throw new PlanError('Pick the subject')
  const state = await StudentLessonState.findOne({ studentId: sid }).lean()
  const p = state?.plan?.[subject]
  if (!state?.plan?.setupAt || !p?.on) throw new PlanError(`${SUBJECT_LABEL[subject]} is not in this student's lesson setup`)
  const to = int(body.to)
  if (!to || to < 1 || to > MAX_PER_LESSON[subject]) throw new PlanError(`How many ${unitOf(subject)} per lesson? (1 to ${MAX_PER_LESSON[subject]})`)
  if (to === p.perLesson) throw new PlanError(`The student already reads ${to} ${unitOf(subject)} per lesson`)
  if (await LessonPlanRequest.exists({ studentId: sid, subject, status: 'pending' })) throw new PlanError('A request for this is already waiting for approval', 409)
  const req = await LessonPlanRequest.create({ studentId: sid, subject, from: p.perLesson, to, reason: String(body.reason || '').trim().slice(0, 500), requestedBy: userId, tutorId })
  const student = await Student.findById(sid).select('name rollNo').lean()
  const who = `${student?.name || 'A student'}${student?.rollNo ? ` (${student.rollNo})` : ''}`
  for (const u of await planHolders()) {
    if (String(u._id) === String(userId)) continue
    await createNotification({
      userId: u._id, type: 'lesson_plan_request', title: 'Lesson length change to approve',
      body: `${userName || 'A tutor'} asks to change ${who}'s ${SUBJECT_LABEL[subject]} from ${p.perLesson} to ${to} ${unitOf(subject)} per lesson.`,
      payload: { requestId: String(req._id), studentId: String(sid) },
    })
  }
  return requestView(await LessonPlanRequest.findById(req._id).populate('studentId', 'name rollNo').populate('requestedBy', 'displayName email').lean())
}

export async function decideRequest(id, approve, { userId, userName = '', note = '' } = {}) {
  if (!mongoose.isValidObjectId(id)) throw new PlanError('Request not found', 404)
  const req = await LessonPlanRequest.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: { status: approve ? 'approved' : 'rejected', decidedBy: userId, decidedAt: new Date(), note: String(note || '').trim().slice(0, 500) } },
    { new: true },
  )
  if (!req) throw new PlanError('This request was already dealt with', 409)
  if (approve) {
    await StudentLessonState.updateOne(
      { studentId: req.studentId, [`plan.${req.subject}.on`]: true },
      { $set: { [`plan.${req.subject}.perLesson`]: req.to, [`plan.${req.subject}.updatedAt`]: new Date(), [`plan.${req.subject}.updatedBy`]: userId } },
    )
  }
  const student = await Student.findById(req.studentId).select('name rollNo').lean()
  const who = `${student?.name || 'the student'}${student?.rollNo ? ` (${student.rollNo})` : ''}`
  const body = approve
    ? `${who} now reads ${req.to} ${unitOf(req.subject)} of ${SUBJECT_LABEL[req.subject]} per lesson, from the next class.`
    : `The change for ${who} (${SUBJECT_LABEL[req.subject]} ${req.from} to ${req.to} ${unitOf(req.subject)}) was not approved${req.note ? `: ${req.note}` : '.'}`
  const told = new Set([String(userId)])
  const tell = async (uid) => {
    if (!uid || told.has(String(uid))) return
    told.add(String(uid))
    await createNotification({ userId: uid, type: 'lesson_plan_decided', title: approve ? 'Lesson length changed' : 'Lesson length request declined', body: `${body}${userName ? ` (${userName})` : ''}`, payload: { requestId: String(req._id), studentId: String(req.studentId) } })
  }
  await tell(req.requestedBy)
  for (const u of await planHolders()) await tell(u._id)
  return requestView(await LessonPlanRequest.findById(req._id).populate('studentId', 'name rollNo').populate('requestedBy', 'displayName email').populate('decidedBy', 'displayName email').lean())
}

export async function cancelRequest(id, { userId, canManage = false } = {}) {
  if (!mongoose.isValidObjectId(id)) throw new PlanError('Request not found', 404)
  const q = { _id: id, status: 'pending' }
  if (!canManage) q.requestedBy = userId
  const req = await LessonPlanRequest.findOneAndUpdate(q, { $set: { status: 'cancelled', decidedAt: new Date() } }, { new: true })
  if (!req) throw new PlanError('Request not found', 404)
  return { ok: true }
}

/** A Quran position as a short label: "Al-Baqarah 5". */
export const positionLabel = (subject, pos) => {
  if (!pos) return ''
  if (subject === 'qaida') return `Qaida lesson ${pos.lesson}, page ${pos.page}, line ${pos.line}`
  return `${surahName(pos.surah)} ${pos.ayah}`
}
