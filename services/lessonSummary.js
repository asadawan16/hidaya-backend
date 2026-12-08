import mongoose from 'mongoose'
import ClassSession from '../models/ClassSession.js'
import LessonEntry from '../models/LessonEntry.js'
import { LESSON_QUALITY } from '../models/LessonEntry.js'
import { summarizeLesson } from '../controllers/portalStudentProgressController.js'
import { isStudentFault, MISSED_REASONS } from '../utils/sessionMissed.js'
import StudentLessonState from '../models/StudentLessonState.js'
import { forecastKhatm, remainingWords, WINDOW_DAYS } from '../utils/lessonForecast.js'
import { TOTAL_WORDS } from '../utils/quranIndex.js'

/**
 * One student's lessons and classes over any range (Phase 2, A5) — the
 * staff progress page and the student's own My Progress read the same thing.
 *
 * Words only exist on structured (v2) lessons; older rows still count as
 * lessons and classes, and their typed pages still count as pages. "Revision"
 * = a portion read before (`repeat`), a revision lesson, or a Hifz sabqi /
 * manzil portion; everything else is new.
 *
 * Dates are PKT calendar days ('YYYY-MM-DD'); both ends are inclusive.
 */

const DAY = /^\d{4}-\d{2}-\d{2}/
export function parseRange(query = {}) {
  const from = DAY.test(String(query.from || '')) ? String(query.from).slice(0, 10) : null
  const to = DAY.test(String(query.to || '')) ? String(query.to).slice(0, 10) : null
  const filter = {}
  if (from) filter.$gte = new Date(`${from}T00:00:00Z`)
  if (to) filter.$lte = new Date(`${to}T00:00:00Z`)
  return { from, to, filter: Object.keys(filter).length ? filter : null }
}

const dayOf = (d) => new Date(d).toISOString().slice(0, 10)
const isRevision = (entry, item) => Boolean(item.repeat) || Boolean(item.fromRevise) || entry.kind === 'revision' || item.portion === 'sabqi' || item.portion === 'manzil'

function pagesOf(item) {
  const from = item.ref?.pageFrom ?? item.fromPage
  if (!from) return 0
  const to = item.ref?.pageTo ?? item.toPage ?? from
  return to >= from ? to - from + 1 : 1
}

export async function studentSummary(studentId, { from, to, filter } = {}) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const dateQ = filter ? { date: filter } : {}
  const [entries, sessions] = await Promise.all([
    LessonEntry.find({ studentId: sid, ...dateQ })
      .sort({ date: -1, createdAt: -1 })
      .limit(2000)
      .populate('tutorId', 'name tutorId')
      .populate('items.curriculumItemId', 'label track')
      .lean(),
    ClassSession.find({ studentId: sid, ...dateQ })
      .select('status attendance missedReason date tutorId')
      .populate('tutorId', 'name tutorId')
      .limit(5000)
      .lean(),
  ])

  const words = { total: 0, new: 0, revision: 0 }
  const pages = { new: 0, revision: 0 }
  const quality = Object.fromEntries(LESSON_QUALITY.map(q => [q, 0]))
  let repeats = 0, mistakes = 0, structured = 0
  const byTeacher = new Map()
  const byDay = new Map()
  const teacher = (t) => {
    const k = t?._id ? String(t._id) : 'none'
    if (!byTeacher.has(k)) byTeacher.set(k, { tutorId: t?._id || null, name: t?.name || 'Unknown', lessons: 0, words: 0, held: 0, missed: 0, quality: Object.fromEntries(LESSON_QUALITY.map(q => [q, 0])) })
    return byTeacher.get(k)
  }
  const day = (d) => {
    const k = dayOf(d)
    if (!byDay.has(k)) byDay.set(k, { day: k, words: 0, lessons: 0, held: 0, missed: 0, excused: 0 })
    return byDay.get(k)
  }

  for (const e of entries) {
    const t = teacher(e.tutorId)
    const d = day(e.date)
    t.lessons++; d.lessons++
    if (e.schemaVersion >= 2) structured++
    if (e.quality && quality[e.quality] != null) { quality[e.quality]++; t.quality[e.quality]++ }
    for (const it of e.items || []) {
      const rev = isRevision(e, it)
      const w = Number(it.words) || 0
      words.total += w
      words[rev ? 'revision' : 'new'] += w
      t.words += w; d.words += w
      pages[rev ? 'revision' : 'new'] += pagesOf(it)
      if (it.repeat) repeats++
      mistakes += it.mistakes?.length || 0
    }
  }

  const classes = { total: sessions.length, held: 0, missed: 0, excused: 0, late: 0, upcoming: 0, byReason: Object.fromEntries(MISSED_REASONS.map(r => [r, 0])) }
  for (const s of sessions) {
    if (s.status === 'completed') {
      classes.held++
      if (s.attendance === 'late') classes.late++
      teacher(s.tutorId).held++; day(s.date).held++
    } else if (s.status === 'missed') {
      const reason = s.missedReason || 'student_absent'
      classes.byReason[reason] = (classes.byReason[reason] || 0) + 1
      if (isStudentFault(s.missedReason)) { classes.missed++; teacher(s.tutorId).missed++; day(s.date).missed++ } else { classes.excused++; day(s.date).excused++ }
    } else {
      classes.upcoming++
    }
  }

  // Pace over the range — or, for all time, from the first lesson to the last.
  const lessonDays = entries.map(e => dayOf(e.date)).sort()
  const spanFrom = from || lessonDays[0]
  const spanTo = to || lessonDays[lessonDays.length - 1]
  const spanDays = spanFrom && spanTo ? Math.max(1, Math.round((Date.parse(spanTo) - Date.parse(spanFrom)) / 86400_000) + 1) : 0
  const weeks = spanDays ? Math.max(1, spanDays / 7) : 0
  const pace = {
    spanDays,
    wordsPerClass: structured ? Math.round(words.total / structured) : null,
    newWordsPerWeek: weeks && structured ? Math.round(words.new / weeks) : null,
    classesPerWeek: weeks ? Math.round((classes.held / weeks) * 10) / 10 : null,
  }

  const attendanceRate = classes.held + classes.missed ? Math.round((classes.held / (classes.held + classes.missed)) * 100) : null

  return {
    range: { from: from || null, to: to || null },
    words, pages, repeats, mistakes, quality, pace, classes, attendanceRate,
    lessons: {
      total: entries.length,
      structured,
      list: entries.slice(0, 300).map(e => ({
        _id: e._id,
        date: e.date,
        tutorName: e.tutorId?.name || '',
        taught: summarizeLesson(e),
        quality: e.quality || '',
        wordsRead: e.wordsRead ?? null,
        mistakes: (e.items || []).reduce((n, it) => n + (it.mistakes?.length || 0), 0),
        repeat: (e.items || []).some(it => it.repeat),
      })),
    },
    perTeacher: [...byTeacher.values()].sort((a, b) => b.lessons + b.held - (a.lessons + a.held)),
    perDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  }
}

/**
 * When the student would finish the Quran at their current pace (A7), from
 * structured Quran lessons only (older rows have no words) and the
 * continue-from position. Optional target date from StudentLessonState.
 */
export async function quranForecast(studentId, { today = new Date() } = {}) {
  const sid = new mongoose.Types.ObjectId(String(studentId))
  const since = new Date(today.getTime() - 400 * 86400_000)
  const [state, entries, held] = await Promise.all([
    StudentLessonState.findOne({ studentId: sid }).select('quran targetKhatmDate').lean(),
    LessonEntry.find({ studentId: sid, schemaVersion: 2, 'items.ref.kind': 'quran', date: { $gte: since } })
      .select('date kind items.ref.kind items.ref.surah items.ref.ayahFrom items.ref.surahTo items.ref.ayahTo items.words items.repeat items.portion items.fromRevise').lean(),
    ClassSession.find({ studentId: sid, status: 'completed', date: { $gte: new Date(today.getTime() - (WINDOW_DAYS + 1) * 86400_000) } })
      .select('date').lean(),
  ])
  const lessons = entries.map(e => ({
    date: e.date,
    // New words only: repeats, Hifz sabqi / manzil, revise items and revision lessons aren't pace.
    words: (e.items || []).filter(it => it.ref?.kind === 'quran' && !isRevision(e, it)).reduce((n, it) => n + (Number(it.words) || 0), 0),
  }))
  // In para 30 and never read before it → reading Juz Amma first (paras 1–29 still to come).
  const inAmma = state?.quran?.surah >= 78
  const ammaFirst = inAmma && !(await LessonEntry.exists({ studentId: sid, schemaVersion: 2, items: { $elemMatch: { 'ref.kind': 'quran', 'ref.surah': { $lt: 78 } } } }))
  // The progress so far, for the chart: how much of the Quran was done after
  // each new-reading lesson (from where its portion ended), never going back.
  const percentAt = (surah, ayah) => Math.round(((TOTAL_WORDS - remainingWords(surah, ayah, { ammaFirst })) / TOTAL_WORDS) * 1000) / 10
  const history = []
  let best = 0
  for (const e of [...entries].sort((a, b) => new Date(a.date) - new Date(b.date))) {
    for (const it of e.items || []) {
      if (it.ref?.kind !== 'quran' || isRevision(e, it) || !it.ref.surah) continue
      const pct = percentAt(it.ref.surahTo || it.ref.surah, it.ref.ayahTo || it.ref.ayahFrom)
      if (pct < best) continue
      best = pct
      const day = new Date(e.date).toISOString().slice(0, 10)
      const last = history[history.length - 1]
      if (last && last.date === day) last.percent = pct
      else history.push({ date: day, percent: pct })
    }
  }
  return {
    ...forecastKhatm({ position: state?.quran, lessons, classDates: held.map(c => c.date), target: state?.targetKhatmDate, ammaFirst, today }),
    ammaFirst,
    targetKhatmDate: state?.targetKhatmDate || null,
    history: history.slice(-120),
  }
}
