import mongoose from 'mongoose'
import { refreshRisk } from './studentRisk.js'
import { hearRevision, revisionView } from './hifzRevision.js'
import LessonEntry, { LESSON_QUALITY, WEAK_QUALITY, LESSON_SUBJECTS } from '../models/LessonEntry.js'
import { afterPlanLessonSaved, plannedLessons, planView, revisionFor, subjectMatch, nextInOrder } from './lessonPlan.js'
import StudentLessonState from '../models/StudentLessonState.js'
import ReviseItem from '../models/ReviseItem.js'
import LessonSettings from '../models/LessonSettings.js'
import CurriculumItem from '../models/CurriculumItem.js'
import Student from '../models/Student.js'
import { SURAH_AYAHS, SURAH_NAMES, ayahIndex, isAyah, juzOf, wordsInRange } from '../utils/quranIndex.js'
import { qaidaLesson, qaidaCells, revisionLines } from '../utils/qaidaIndex.js'

/**
 * Phase 2 lessons (A1–A4): everything that decides something about a
 * structured lesson lives here, shared by createLesson (Lessons page) and
 * completeSession (the class flow).
 *
 *   prepareLesson(body)          validate refs, count words, compose the old strings
 *   afterLessonSaved(entry, …)   repeats, the student's state, revise items
 *   nextLesson(studentId)        continue-from, opening, checklist, pop-ups
 *
 * The server never trusts a word count from the browser: words come from
 * utils/quranIndex.js / qaidaIndex.js / the curriculum item's meta.wordCount.
 */

export class LessonError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

const int = (v) => { const n = Number(v); return Number.isInteger(n) ? n : null }
const surahName = (n) => SURAH_NAMES[n - 1]?.[1] || `Surah ${n}`
const MAX_MISTAKES = 300
const MISTAKE_KINDS = ['letter', 'harakat', 'madd', 'tajweed', 'memory']

/** "Al-Baqarah 1 to 5", "Al-Baqarah 286 to Aal-E-Imran 3", "Qaida 4 · page 1 · lines 2 to 3" (no dashes: Dec 2026). */
export function refLabel(ref) {
  if (!ref) return ''
  if (ref.kind === 'quran') {
    const s = ref.surah, e = ref.surahTo || ref.surah
    const a = ref.ayahFrom, b = ref.ayahTo || ref.ayahFrom
    if (e !== s) return `${surahName(s)} ${a} to ${surahName(e)} ${b}`
    return `${surahName(s)} ${a}${b !== a ? ` to ${b}` : ''}`
  }
  if (ref.kind === 'qaida') {
    const l = qaidaLesson(ref.qaidaLesson)
    const lines = ref.lineFrom ? ` · line${ref.lineTo && ref.lineTo !== ref.lineFrom ? `s ${ref.lineFrom} to ${ref.lineTo}` : ` ${ref.lineFrom}`}` : ''
    return `Qaida ${ref.qaidaLesson}${l ? ` (${l.title})` : ''}${ref.qaidaPage ? ` · page ${ref.qaidaPage}` : ''}${lines}`
  }
  return ''
}

const unitLabel = (page, line) => [page ? `Page ${page}` : '', line ? (page ? `L${line}` : `Line ${line}`) : ''].filter(Boolean).join(', ')

function cleanQuranRef(r) {
  const surah = int(r.surah), ayahFrom = int(r.ayahFrom) || 1
  const surahTo = int(r.surahTo) || surah
  const ayahTo = int(r.ayahTo) || (surahTo === surah ? ayahFrom : null)
  if (!isAyah(surah, ayahFrom)) throw new LessonError(`There is no ayah ${surah}:${ayahFrom}`)
  if (!isAyah(surahTo, ayahTo)) throw new LessonError(`There is no ayah ${surahTo}:${ayahTo}`)
  if (ayahIndex(surahTo, ayahTo) < ayahIndex(surah, ayahFrom)) throw new LessonError('The lesson ends before it starts — check the ayahs')
  const out = { kind: 'quran', surah, ayahFrom, ayahTo, juz: int(r.juz) || juzOf(surah, ayahFrom) }
  if (surahTo !== surah) out.surahTo = surahTo
  for (const k of ['pageFrom', 'pageTo', 'lineFrom', 'lineTo']) if (int(r[k]) > 0) out[k] = int(r[k])
  return out
}

function cleanQaidaRef(r) {
  const lesson = qaidaLesson(r.qaidaLesson)
  if (!lesson) throw new LessonError(`There is no Qaida lesson ${r.qaidaLesson}`)
  const page = int(r.qaidaPage) || 1
  const lines = lesson.pages[page - 1]
  if (!lines) throw new LessonError(`Qaida lesson ${lesson.n} has no page ${page}`)
  const lineFrom = Math.min(lines.length, Math.max(1, int(r.lineFrom) || 1))
  const lineTo = Math.min(lines.length, Math.max(lineFrom, int(r.lineTo) || lineFrom))
  return { kind: 'qaida', qaidaLesson: lesson.n, qaidaPage: page, lineFrom, lineTo }
}

function cleanMistakes(list, userId) {
  if (!Array.isArray(list)) return undefined
  return list.slice(0, MAX_MISTAKES).map(m => {
    const out = { kind: MISTAKE_KINDS.includes(m?.kind) ? m.kind : 'letter', mark: String(m?.mark || '').slice(0, 40), note: String(m?.note || '').slice(0, 300) }
    if (/^\d{1,3}:\d{1,3}$/.test(String(m?.verseKey || ''))) out.verseKey = m.verseKey
    for (const k of ['position', 'qaidaLesson', 'qaidaPage', 'qaidaLine', 'cell', 'unitIndex']) if (int(m?.[k]) != null && int(m[k]) >= 0) out[k] = int(m[k])
    if (userId) out.by = userId
    return out
  })
}

/**
 * Is a mark inside the item's text? A mark left over from a range the tutor
 * then changed (another surah, fewer ayahs, another Qaida page) is dropped.
 * A mark with no place on the text (no verse / line) is kept as it is.
 */
export function mistakeInRange(ref, m) {
  if (ref?.kind === 'quran' && m.verseKey) {
    const [s, a] = m.verseKey.split(':').map(Number)
    const at = ayahIndex(s, a)
    return at >= 0 && at >= ayahIndex(ref.surah, ref.ayahFrom) && at <= ayahIndex(ref.surahTo || ref.surah, ref.ayahTo || ref.ayahFrom)
  }
  if (ref?.kind === 'qaida' && (m.qaidaLesson != null || m.qaidaPage != null || m.qaidaLine != null)) {
    if (m.qaidaLesson != null && m.qaidaLesson !== ref.qaidaLesson) return false
    if (m.qaidaPage != null && m.qaidaPage !== ref.qaidaPage) return false
    return m.qaidaLine == null || (m.qaidaLine >= ref.lineFrom && m.qaidaLine <= (ref.lineTo || ref.lineFrom))
  }
  return true
}

/** New reading: not a repeat, not Hifz revision (sabqi / manzil), not a revise item added back. */
export const isNewPortion = (item) => !item.repeat && !['sabqi', 'manzil'].includes(item.portion) && !item.fromRevise

/**
 * Turn a lesson body from the browser into what is stored. Classic items (no
 * `ref`) pass through untouched; structured ones get their words counted and
 * the old display strings (ayah, fromUnit/toUnit, pages/lines) composed, so
 * every older reader — and the mobile app — shows them.
 */
export async function prepareLesson(lesson = {}, { userId } = {}) {
  const raw = Array.isArray(lesson.items) ? lesson.items : []
  const itemIds = raw.map(it => it?.curriculumItemId).filter(id => mongoose.isValidObjectId(id))
  const curriculum = new Map((await CurriculumItem.find({ _id: { $in: itemIds } }).select('track label meta').lean()).map(c => [String(c._id), c]))
  const items = []
  let structured = false
  let wordsRead = 0
  for (const it of raw) {
    if (!it) continue
    const kind = it.ref?.kind
    if (!kind) {
      if (it.curriculumItemId) items.push(it)
      continue
    }
    structured = true
    const out = { portion: ['', 'new', 'sabqi', 'manzil'].includes(it.portion) ? it.portion : '' }
    if (it.curriculumItemId && curriculum.has(String(it.curriculumItemId))) out.curriculumItemId = it.curriculumItemId
    // Added back from "Still to revise": revision, never the next new portion.
    if (it.fromRevise === true) out.fromRevise = true
    // Dec 2026: the reading subject (its own place and setup) and "Repeat next class".
    if (kind !== 'item') {
      const subject = LESSON_SUBJECTS.includes(it.subject) ? it.subject : ''
      if (kind === 'qaida') out.subject = 'qaida'
      else if (subject === 'nazra' || subject === 'hifz') out.subject = subject
      if (it.repeatNext === true) out.repeatNext = true
    }
    if (kind === 'quran') {
      out.ref = cleanQuranRef(it.ref)
      out.words = wordsInRange(out.ref.surah, out.ref.ayahFrom, out.ref.surahTo || out.ref.surah, out.ref.ayahTo)
      out.ayah = refLabel(out.ref)
      if (out.ref.pageFrom || out.ref.lineFrom) { out.fromPage = out.ref.pageFrom; out.fromLine = out.ref.lineFrom }
      if (out.ref.pageTo || out.ref.lineTo) { out.toPage = out.ref.pageTo; out.toLine = out.ref.lineTo }
    } else if (kind === 'qaida') {
      out.ref = cleanQaidaRef(it.ref)
      out.words = qaidaCells(out.ref.qaidaLesson, out.ref.qaidaPage, out.ref.lineFrom, out.ref.lineTo)
      out.fromLine = out.ref.lineFrom
      out.toLine = out.ref.lineTo
      out.ayah = refLabel(out.ref)
    } else if (kind === 'item') {
      const c = curriculum.get(String(it.curriculumItemId))
      if (!c) throw new LessonError('Pick the kalima, dua or topic that was read')
      out.ref = { kind: 'item' }
      out.words = c.meta?.wordCount || 0
    } else {
      throw new LessonError('Unknown lesson type')
    }
    out.fromUnit = unitLabel(out.fromPage, out.fromLine)
    out.toUnit = unitLabel(out.toPage, out.toLine)
    if (LESSON_QUALITY.includes(it.quality)) out.quality = it.quality
    const mistakes = cleanMistakes(it.mistakes, userId)?.filter(m => mistakeInRange(out.ref, m))
    if (mistakes?.length) out.mistakes = mistakes
    wordsRead += out.words
    items.push(out)
  }

  const fields = { items }
  if (Array.isArray(lesson.hifzRevision)) {
    const seen = new Set()
    fields.hifzRevision = lesson.hifzRevision.slice(0, 40)
      .map(h => ({ n: int(h?.n), grade: h?.grade }))
      .filter(h => h.n >= 1 && h.n <= 114 && ['weak', 'pass', 'strong'].includes(h.grade) && !seen.has(h.n) && seen.add(h.n))
  }
  if (Array.isArray(lesson.portionRevision)) {
    const seen = new Set()
    fields.portionRevision = lesson.portionRevision.slice(0, 20)
      .map(g => ({ key: String(g?.key || '').slice(0, 40), grade: g?.grade, ...(g?.recent === true ? { recent: true } : {}) }))
      .filter(g => /^[qk]:[\d:-]+$/.test(g.key) && ['weak', 'pass', 'strong'].includes(g.grade) && !seen.has(g.key) && seen.add(g.key))
  }
  if (structured || lesson.schemaVersion === 2) {
    fields.schemaVersion = 2
    fields.wordsRead = wordsRead
    if (LESSON_QUALITY.includes(lesson.quality)) fields.quality = lesson.quality
    else {
      // The class's quality is its weakest rated part.
      const rated = items.map(i => LESSON_QUALITY.indexOf(i.quality)).filter(i => i >= 0)
      if (rated.length) fields.quality = LESSON_QUALITY[Math.min(...rated)]
    }
    if (lesson.opening) fields.opening = { dua: Boolean(lesson.opening.dua), durood: Boolean(lesson.opening.durood) }
    if (Array.isArray(lesson.checklist)) {
      fields.checklist = lesson.checklist.slice(0, 20).filter(c => c?.key).map(c => ({ key: String(c.key).slice(0, 40), label: String(c.label || '').slice(0, 80), done: Boolean(c.done) }))
    }
    if (Array.isArray(lesson.popups)) {
      fields.popups = lesson.popups.slice(0, 10).filter(p => p?.key).map(p => ({
        key: String(p.key), contentKey: String(p.contentKey || '').slice(0, 80),
        result: ['good', 'weak', 'skipped'].includes(p.result) ? p.result : '',
        ...(p.ref?.kind === 'qaida' ? { ref: cleanQaidaRef(p.ref) } : {}),
      }))
    }
  }
  return fields
}

// The structured-only fields. A lesson saved again with the quick (classic)
// form must lose them, or it keeps the old words, quality and checklist.
const V2_FIELDS = ['schemaVersion', 'wordsRead', 'quality', 'opening', 'checklist', 'popups', 'hifzRevision', 'portionRevision']

/** `fields` for entry.set(): a classic save clears what an earlier structured save left. */
export function lessonFields(fields) {
  if (fields.schemaVersion === 2) return fields
  const out = { ...fields }
  for (const k of V2_FIELDS) if (!(k in out)) out[k] = undefined
  return out
}

// ── After a save ───────────────────────────────────────────────────────────

const span = (ref) => {
  if (ref?.kind !== 'quran') return null
  const a = ayahIndex(ref.surah, ref.ayahFrom), b = ayahIndex(ref.surahTo || ref.surah, ref.ayahTo || ref.ayahFrom)
  return a < 0 || b < 0 ? null : [a, b]
}
const sameQaida = (x, y) => x?.kind === 'qaida' && y?.kind === 'qaida' && x.qaidaLesson === y.qaidaLesson && x.qaidaPage === y.qaidaPage
  && x.lineFrom <= (y.lineTo || y.lineFrom) && y.lineFrom <= (x.lineTo || x.lineFrom)
const overlaps = (x, y) => {
  if (x?.kind === 'qaida') return sameQaida(x, y)
  const a = span(x), b = span(y)
  return Boolean(a && b && a[0] <= b[1] && b[0] <= a[1])
}

/**
 * Repeats, the student's lesson state, and revise items, after a structured
 * lesson is saved. `isNew` = the class's first save (a re-log doesn't count
 * the class twice).
 */
export async function afterLessonSaved(entry, { isNew = true, userId } = {}) {
  // Hifz revision (D2) moves for every lesson, structured or classic.
  await hearRevision(entry)
  const studentId = entry.studentId
  if (entry.schemaVersion !== 2) {
    // A word-by-word lesson re-logged with the quick form: what it left goes.
    if (!isNew) {
      await ReviseItem.deleteMany({ lessonEntryId: entry._id, status: 'open' })
      await refreshPosition(studentId)
    }
    return entry
  }

  // Repeats: the same portion read in an earlier lesson.
  const earlier = await LessonEntry.find({ studentId, schemaVersion: 2, _id: { $ne: entry._id }, date: { $lte: entry.date } })
    .sort({ date: -1 }).limit(300).select('items.ref').lean()
  const seen = earlier.flatMap(e => (e.items || []).map(i => i.ref).filter(Boolean))
  let changed = false
  for (const it of entry.items) {
    if (!it.ref || it.ref.kind === 'item') continue
    const rep = seen.some(r => overlaps(it.ref, r))
    if (it.repeat !== rep) { it.repeat = rep; changed = true }
  }
  if (changed) await entry.save()

  const state = await StudentLessonState.findOneAndUpdate(
    { studentId },
    { $setOnInsert: { studentId }, ...(isNew ? { $inc: { classCount: 1 } } : {}) },
    { upsert: true, new: true },
  )
  // Where the student is now.
  await refreshPosition(studentId)
  // The pop-ups this class showed are now "last shown" at this class number.
  if (entry.popups?.length) {
    for (const p of entry.popups) {
      state.lastShown[p.key] = state.classCount
      if (p.key === 'kalima' && p.contentKey) state.lastShown.kalimaKey = p.contentKey
    }
    await state.save()
  }

  // Revise items: rebuilt for this lesson (so a re-log replaces, never piles up)…
  await ReviseItem.deleteMany({ lessonEntryId: entry._id, status: 'open' })
  const toOpen = []
  for (const it of entry.items) {
    if (!it.ref) continue
    const ref = { ...it.ref.toObject?.() ?? it.ref, ...(it.curriculumItemId ? { curriculumItemId: it.curriculumItemId } : {}) }
    if (it.mistakes?.length) {
      toOpen.push({ studentId, source: 'mistake', ref, marks: it.mistakes.map(m => ({ verseKey: m.verseKey, position: m.position, qaidaLine: m.qaidaLine, cell: m.cell, unitIndex: m.unitIndex, mark: m.mark, kind: m.kind, note: m.note })), lessonEntryId: entry._id, createdBy: userId })
    } else if (WEAK_QUALITY.includes(it.quality)) {
      toOpen.push({ studentId, source: 'weak_rating', ref, marks: [], lessonEntryId: entry._id, createdBy: userId })
    }
  }
  if (toOpen.length) await ReviseItem.insertMany(toOpen)
  // …and read well again (Good or better, no mistakes) clears older open ones.
  const cleanReads = entry.items.filter(it => it.ref && !it.mistakes?.length && LESSON_QUALITY.indexOf(it.quality) >= LESSON_QUALITY.indexOf('good'))
  if (cleanReads.length) {
    const open = await ReviseItem.find({ studentId, status: 'open', lessonEntryId: { $ne: entry._id } })
    for (const ri of open) {
      if (cleanReads.some(it => overlaps(it.ref, ri.ref) || (it.ref.kind === 'item' && ri.ref.kind === 'item' && String(it.curriculumItemId) === String(ri.ref.curriculumItemId)))) {
        ri.status = 'cleared'
        ri.clearedAt = new Date()
        if (userId) ri.clearedBy = userId
        await ri.save()
      }
    }
  }
  // The older-lessons ladder (Dec 2026): new portions join, graded revision moves.
  await afterPlanLessonSaved(entry)
  // Needs attention (A6) moves with every lesson.
  await refreshRisk(studentId)
  return entry
}

// The latest new portion of each kind: a lesson from the newest class date
// (never an older class logged or changed late), not a repeat, not Hifz
// sabqi/manzil, not a revise item, not a revision lesson.
// Quran is split by subject (Dec 2026): Nazra reading and Hifz memorising each
// keep their own place; older rows with no subject count Hifz by portion 'new'.
const NEW_ITEM = (subject) => ({ ...subjectMatch(subject), repeat: { $ne: true }, portion: { $nin: ['sabqi', 'manzil'] }, fromRevise: { $ne: true } })
const itemSubject = (i) => i.subject || (i.ref?.kind === 'qaida' ? 'qaida' : i.portion === 'new' ? 'hifz' : 'nazra')

async function latestNew(studentId, subject) {
  const e = await LessonEntry.findOne({ studentId, schemaVersion: 2, kind: { $ne: 'revision' }, items: { $elemMatch: NEW_ITEM(subject) } })
    .sort({ date: -1, createdAt: -1 }).select('date items').lean()
  if (!e) return null
  return { item: [...e.items].reverse().find(i => i.ref && i.ref.kind !== 'item' && itemSubject(i) === subject && isNewPortion(i)), at: e.date }
}

/**
 * Continue-from, worked out again from the lessons (so a re-log, a late log
 * for an older class or a deleted lesson can never move it backwards).
 */
export async function refreshPosition(studentId) {
  const [q, k, h] = await Promise.all([latestNew(studentId, 'nazra'), latestNew(studentId, 'qaida'), latestNew(studentId, 'hifz')])
  const $set = {}, $unset = {}
  if (q?.item) {
    const r = q.item.ref
    $set.quran = { surah: r.surahTo || r.surah, ayah: r.ayahTo || r.ayahFrom, page: r.pageTo || r.pageFrom, juz: juzOf(r.surahTo || r.surah, r.ayahTo || r.ayahFrom), at: q.at }
  } else $unset.quran = 1
  if (k?.item) $set.qaida = { lesson: k.item.ref.qaidaLesson, page: k.item.ref.qaidaPage, line: k.item.ref.lineTo || k.item.ref.lineFrom, at: k.at }
  else $unset.qaida = 1
  if (h?.item) $set.hifz = { surah: h.item.ref.surahTo || h.item.ref.surah, ayah: h.item.ref.ayahTo || h.item.ref.ayahFrom, at: h.at }
  else $unset.hifz = 1
  const update = { $setOnInsert: { studentId } }
  if (Object.keys($set).length) update.$set = $set
  if (Object.keys($unset).length) update.$unset = $unset
  await StudentLessonState.updateOne({ studentId }, update, { upsert: true })
}

/**
 * A class's lesson was deleted (the class was reset): its revise items go, the
 * class no longer counts, continue-from and needs attention are worked out again.
 */
export async function lessonRemoved(entry) {
  if (!entry) return
  const studentId = entry.studentId
  await ReviseItem.deleteMany({ lessonEntryId: entry._id })
  if (entry.schemaVersion === 2) {
    await StudentLessonState.updateOne({ studentId, classCount: { $gt: 0 } }, { $inc: { classCount: -1 } })
    await refreshPosition(studentId)
  }
  await refreshRisk(studentId)
}

// ── What the next class opens with ─────────────────────────────────────────

// A small seeded random, so re-opening the runner shows the same Qaida lines.
function seeded(seedText) {
  let h = 2166136261
  for (const c of String(seedText)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) }
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 100000) / 100000 }
}

const KALIMAS = ['kalima-tayyab', 'kalima-shahadat', 'kalima-tamjeed', 'kalima-tawheed', 'kalima-istighfar', 'kalima-radd-e-kufr']

function nextAyah(surah, ayah) {
  if (!surah || !ayah) return null
  if (ayah < SURAH_AYAHS[surah - 1]) return { surah, ayah: ayah + 1 }
  return surah < 114 ? { surah: surah + 1, ayah: 1 } : null
}

/**
 * The class runner's one call: where to continue, how the class opens, the
 * student's checklist, the revision pop-ups due today and open revise items.
 */
export async function nextLesson(studentId) {
  const [student, state, settings, revise] = await Promise.all([
    Student.findById(studentId).select('name rollNo performanceTags status courseLabels').lean(),
    StudentLessonState.findOne({ studentId }).lean(),
    LessonSettings.getSettings(),
    ReviseItem.find({ studentId, status: 'open' }).sort({ createdAt: -1 }).limit(8).lean(),
  ])
  if (!student) throw new LessonError('Student not found', 404)
  const hifz = await revisionView(studentId)
  const classNumber = (state?.classCount || 0) + 1
  const last = state?.lastShown || {}
  const weak = Boolean(state?.revisionMode) || (student.performanceTags || []).includes('weak')

  const popups = []
  for (const rule of settings.popups || []) {
    if (!rule.enabled) continue
    if (rule.who === 'revision' && !weak) continue
    if (classNumber - (last[rule.key] || 0) < rule.every) continue
    if (rule.key === 'qaida_lines') {
      const reached = state?.qaida?.lesson || 99
      let pool = revisionLines().filter(l => l.lesson <= reached)
      if (!pool.length) pool = revisionLines()
      const rand = seeded(`${studentId}:${classNumber}`)
      const picked = []
      while (picked.length < Math.min(rule.count || 3, pool.length)) {
        const l = pool[Math.floor(rand() * pool.length)]
        if (!picked.some(p => p.lesson === l.lesson && p.page === l.page && p.line === l.line)) picked.push(l)
      }
      popups.push({ key: rule.key, label: rule.label, lines: picked })
    } else if (rule.key === 'kalima') {
      const i = KALIMAS.indexOf(last.kalimaKey)
      const key = KALIMAS[(i + 1) % KALIMAS.length]
      popups.push({ key: rule.key, label: rule.label, contentKey: `kalimas:${key}` })
    } else {
      popups.push({ key: rule.key, label: rule.label, contentKey: rule.ref })
    }
  }

  const q = state?.quran
  // The lesson setup (Dec 2026): today's planned portions and what is read again.
  const planned = await plannedLessons(studentId, state)
  const revision = await revisionFor(studentId, state, { planned })
  return {
    student: { id: String(student._id), name: student.name, rollNo: student.rollNo || '' },
    classNumber,
    revisionMode: Boolean(state?.revisionMode),
    // A Hifz student: the lesson editor asks New / Sabqi / Manzil for Quran.
    hifz: (student.courseLabels || []).includes('hifz') || hifz.due.length + hifz.upcoming.length > 0,
    continueFrom: {
      quran: q?.surah ? { last: { surah: q.surah, ayah: q.ayah, page: q.page || null, juz: q.juz || null }, next: nextAyah(q.surah, q.ayah) } : null,
      hifz: state?.hifz?.surah ? { last: { surah: state.hifz.surah, ayah: state.hifz.ayah }, next: nextInOrder(state?.plan?.hifz?.order || 'reverse_surahs', state.hifz.surah, state.hifz.ayah) } : null,
      qaida: state?.qaida?.lesson ? { lesson: state.qaida.lesson, page: state.qaida.page, line: state.qaida.line } : null,
    },
    opening: (settings.openingSequence || []).filter(o => o.enabled).map(o => ({ key: o.key, label: o.label, contentKey: o.ref })),
    checklist: state?.checklist || [],
    popups,
    revise: revise.map(r => ({ id: String(r._id), source: r.source, ref: r.ref, label: refLabel(r.ref), marks: r.marks?.length || 0, since: r.createdAt })),
    // Hifz surahs due on the revision ladder today (D2); empty for non-Hifz students.
    hifzRevision: hifz.due.slice(0, 10),
    hifzUpcoming: hifz.upcoming.slice(0, 3),
    mushaf: settings.mushaf,
    plan: planView(state),
    planned,
    revision,
  }
}

// A checklist key from the label: an English slug, or (Urdu and other
// scripts, which slug to nothing) a short hash of the label, so two Urdu
// items never share a key.
const slug = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
function checklistKey(key, label) {
  const k = slug(key) || slug(label)
  if (k) return k
  const text = String(label || '').trim()
  if (!text) return ''
  let h = 2166136261
  for (const c of text) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) }
  return `item_${(h >>> 0).toString(36)}`
}

/** The per-student bits a tutor or the office can change. */
export async function updateLessonState(studentId, { checklist, revisionMode, targetKhatmDate } = {}) {
  const set = {}
  if (Array.isArray(checklist)) {
    const used = new Set()
    set.checklist = checklist.slice(0, 12)
      .map(c => ({ key: checklistKey(c?.key, c?.label), label: String(c?.label || '').trim().slice(0, 80) }))
      .filter(c => c.key && c.label)
      .map(c => {
        let key = c.key
        for (let i = 2; used.has(key); i++) key = `${c.key.slice(0, 36)}_${i}`
        used.add(key)
        return { ...c, key }
      })
  }
  if (typeof revisionMode === 'boolean') set.revisionMode = revisionMode
  if (targetKhatmDate !== undefined) set.targetKhatmDate = targetKhatmDate ? new Date(targetKhatmDate) : null
  return StudentLessonState.findOneAndUpdate({ studentId }, { $setOnInsert: { studentId }, $set: set }, { upsert: true, new: true }).lean()
}
