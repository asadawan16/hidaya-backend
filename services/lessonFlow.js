import mongoose from 'mongoose'
import { refreshRisk } from './studentRisk.js'
import { hearRevision, revisionView } from './hifzRevision.js'
import LessonEntry, { LESSON_QUALITY } from '../models/LessonEntry.js'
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

/** "Al-Baqarah 1–5", "Al-Baqarah 286 – Aal-E-Imran 3", "Qaida 4 · page 1 · lines 2–3". */
export function refLabel(ref) {
  if (!ref) return ''
  if (ref.kind === 'quran') {
    const s = ref.surah, e = ref.surahTo || ref.surah
    const a = ref.ayahFrom, b = ref.ayahTo || ref.ayahFrom
    if (e !== s) return `${surahName(s)} ${a} – ${surahName(e)} ${b}`
    return `${surahName(s)} ${a}${b !== a ? `–${b}` : ''}`
  }
  if (ref.kind === 'qaida') {
    const l = qaidaLesson(ref.qaidaLesson)
    const lines = ref.lineFrom ? ` · line${ref.lineTo && ref.lineTo !== ref.lineFrom ? `s ${ref.lineFrom}–${ref.lineTo}` : ` ${ref.lineFrom}`}` : ''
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
    const mistakes = cleanMistakes(it.mistakes, userId)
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
  if (entry.schemaVersion !== 2) return entry
  const studentId = entry.studentId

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

  // Where the student is now.
  const set = {}
  const quran = [...entry.items].reverse().find(i => i.ref?.kind === 'quran' && !i.repeat)
  if (quran) {
    const r = quran.ref
    set.quran = { surah: r.surahTo || r.surah, ayah: r.ayahTo || r.ayahFrom, page: r.pageTo || r.pageFrom, juz: juzOf(r.surahTo || r.surah, r.ayahTo || r.ayahFrom), at: entry.date }
  }
  const qaida = [...entry.items].reverse().find(i => i.ref?.kind === 'qaida' && !i.repeat)
  if (qaida) set.qaida = { lesson: qaida.ref.qaidaLesson, page: qaida.ref.qaidaPage, line: qaida.ref.lineTo || qaida.ref.lineFrom, at: entry.date }
  const state = await StudentLessonState.findOneAndUpdate(
    { studentId },
    { $setOnInsert: { studentId }, ...(Object.keys(set).length ? { $set: set } : {}), ...(isNew ? { $inc: { classCount: 1 } } : {}) },
    { upsert: true, new: true },
  )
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
    } else if (it.quality === 'not_good') {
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
  // Needs attention (A6) moves with every lesson.
  await refreshRisk(studentId)
  return entry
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
    Student.findById(studentId).select('name rollNo performanceTags status').lean(),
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
  return {
    student: { id: String(student._id), name: student.name, rollNo: student.rollNo || '' },
    classNumber,
    revisionMode: Boolean(state?.revisionMode),
    continueFrom: {
      quran: q?.surah ? { last: { surah: q.surah, ayah: q.ayah, page: q.page || null, juz: q.juz || null }, next: nextAyah(q.surah, q.ayah) } : null,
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
  }
}

/** The per-student bits a tutor or the office can change. */
export async function updateLessonState(studentId, { checklist, revisionMode, targetKhatmDate } = {}) {
  const set = {}
  if (Array.isArray(checklist)) {
    set.checklist = checklist.slice(0, 12).map(c => ({ key: String(c?.key || c?.label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40), label: String(c?.label || '').trim().slice(0, 80) })).filter(c => c.key && c.label)
  }
  if (typeof revisionMode === 'boolean') set.revisionMode = revisionMode
  if (targetKhatmDate !== undefined) set.targetKhatmDate = targetKhatmDate ? new Date(targetKhatmDate) : null
  return StudentLessonState.findOneAndUpdate({ studentId }, { $setOnInsert: { studentId }, $set: set }, { upsert: true, new: true }).lean()
}
