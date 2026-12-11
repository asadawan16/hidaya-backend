import { TOTAL_WORDS, SURAH_AYAHS, SURAH_NAMES, JUZ, wordsInRange, juzOf } from './quranIndex.js'

/**
 * Quran completion forecast (Phase 2, A7), after the Unity Hifz Tracker's
 * dars.ts pace() / projectedKhatm(). Pure functions; counts are in WORDS
 * (utils/quranIndex.js), so they mean the same in IndoPak and Uthmani.
 *
 * Remaining = the words after where the student is now. Juz Amma (para 30) is
 * often read first: for such a student (`ammaFirst` — still in para 30 and
 * never read anything before it) paras 1–29 are left too.
 * The pace allows for holidays and missed days like the original (× 0.92).
 */

export const MIN_DAYS = 21     // ~3 weeks of structured Quran lessons first
export const MIN_LESSONS = 4
export const WINDOW_DAYS = 42  // pace from the last six weeks
const BREAKS = 0.92

const LAST = [114, SURAH_AYAHS[113]]
const [JUZ29_END_S, JUZ29_END_A] = JUZ[28][1]

/** Words left to read from just after (surah:ayah) to the end, plus paras 1–29 for a Juz Amma-first reader. */
export function remainingWords(surah, ayah, { ammaFirst = false } = {}) {
  if (!surah || !ayah) return TOTAL_WORDS
  const after = ayah < SURAH_AYAHS[surah - 1] ? [surah, ayah + 1] : surah < 114 ? [surah + 1, 1] : null
  let left = after ? wordsInRange(after[0], after[1], LAST[0], LAST[1]) : 0
  if (ammaFirst && juzOf(surah, ayah) === 30) left += wordsInRange(1, 1, JUZ29_END_S, JUZ29_END_A)
  return left
}

const addDays = (d, n) => new Date(new Date(d).getTime() + n * 86400_000)
const monthLabel = (d) => new Date(d).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })

/**
 * @param {object} input
 * @param {{ surah: number, ayah: number }} input.position  continue-from
 * @param {Array<{ date: Date|string, words: number }>} input.lessons
 *        structured Quran lessons, new words only (repeats left out)
 * @param {Array<Date|string>} [input.classDates]  dates of classes held (any span; the window is applied here)
 * @param {Date|string} [input.target]  the date the family hopes to finish by
 * @param {boolean} [input.ammaFirst]  reading Juz Amma before the rest
 * @param {Date|string} [input.today]
 * @param {{ wordsPerClass: number, classesPerWeek: number, perLesson?: number }} [input.planned]
 *        the lesson setup's pace (Dec 2026): used until there are enough lessons to measure one
 */
export function forecastKhatm({ position, lessons = [], classDates = [], target, ammaFirst = false, today = new Date(), planned } = {}) {
  const now = new Date(today)
  const left = remainingWords(position?.surah, position?.ayah, { ammaFirst })
  const done = Math.max(0, Math.min(100, Math.round(((TOTAL_WORDS - left) / TOTAL_WORDS) * 100)))
  const where = position?.surah
    ? { surah: position.surah, ayah: position.ayah, juz: juzOf(position.surah, position.ayah), label: `${SURAH_NAMES[position.surah - 1]?.[1] || `Surah ${position.surah}`} ${position.ayah}` }
    : null
  const base = { position: where, remainingWords: left, percentDone: done }

  const dated = lessons.filter(l => l.date).sort((a, b) => new Date(a.date) - new Date(b.date))
  const first = dated[0] ? new Date(dated[0].date) : null
  const sinceFirst = first ? Math.floor((now - first) / 86400_000) : 0
  if (!first || sinceFirst < MIN_DAYS || dated.length < MIN_LESSONS) {
    const plan = plannedForecast({ base, left, planned, target, now, unitKey: 'words' })
    if (plan) return { ...plan, readyAfter: first ? addDays(first, MIN_DAYS) : null }
    return {
      ...base,
      enough: false,
      reason: !first ? 'No Quran lessons logged on the lesson page yet' : 'Not enough data yet — about 3 weeks of lessons are needed',
      readyAfter: first ? addDays(first, MIN_DAYS) : null,
    }
  }

  const windowDays = Math.min(WINDOW_DAYS, sinceFirst)
  const from = addDays(now, -windowDays)
  const inWindow = dated.filter(l => new Date(l.date) >= from)
  const words = inWindow.reduce((n, l) => n + (Number(l.words) || 0), 0)
  const weeks = windowDays / 7
  const classesHeld = classDates.filter(d => new Date(d) >= from && new Date(d) <= now).length
  const wordsPerWeek = Math.round(words / weeks)
  const pace = {
    windowDays,
    wordsPerWeek,
    wordsPerClass: inWindow.length ? Math.round(words / inWindow.length) : 0,
    classesPerWeek: Math.round((classesHeld / weeks) * 10) / 10,
  }
  if (left === 0) return { ...base, enough: true, basis: 'measured', pace, finished: true, forecast: null }
  if (wordsPerWeek <= 0) {
    // Nothing new lately: the setup's pace still says when, if there is one.
    const plan = plannedForecast({ base, left, planned, target, now, unitKey: 'words' })
    if (plan) return plan
    return { ...base, enough: true, basis: 'measured', pace, forecast: null, reason: 'No new Quran read in the last weeks' }
  }
  return withTarget({ ...base, enough: true, basis: 'measured', pace, forecast: when(now, left, wordsPerWeek) }, { left, perWeek: wordsPerWeek, target, now, unitKey: 'words' })
}

function when(now, left, perWeek) {
  const weeksLeft = left / (perWeek * BREAKS)
  const date = addDays(now, Math.round(weeksLeft * 7))
  return { date, month: monthLabel(date), weeks: Math.round(weeksLeft) }
}

function withTarget(out, { left, perWeek, target, now, unitKey }) {
  if (!target) return out
  const t = new Date(target)
  const weeksToTarget = (t - now) / (7 * 86400_000)
  const needed = weeksToTarget > 0 ? Math.ceil(left / (weeksToTarget * BREAKS)) : null
  out.target = {
    date: t,
    month: monthLabel(t),
    [`${unitKey}PerWeekNeeded`]: needed,
    onTrack: needed != null && perWeek >= needed,
    passed: weeksToTarget <= 0,
  }
  return out
}

/**
 * The forecast from the lesson setup: amount per class × classes a week.
 * Null when the setup can't say (no setup, no classes in the timetable).
 */
function plannedForecast({ base, left, planned, target, now, unitKey }) {
  const perClass = Number(planned?.[`${unitKey}PerClass`]) || 0
  const classesPerWeek = Number(planned?.classesPerWeek) || 0
  if (perClass <= 0 || classesPerWeek <= 0) return null
  const perWeek = Math.round(perClass * classesPerWeek)
  const pace = { [`${unitKey}PerWeek`]: perWeek, [`${unitKey}PerClass`]: perClass, classesPerWeek, perLesson: planned.perLesson || null }
  if (left === 0) return { ...base, enough: true, basis: 'plan', pace, finished: true, forecast: null }
  return withTarget({ ...base, enough: true, basis: 'plan', pace, forecast: when(now, left, perWeek) }, { left, perWeek, target, now, unitKey })
}

/**
 * The same forecast for any amount (Qaida lines, Hifz words): measured from
 * the lessons once there are enough, else the setup's pace.
 *   lessons: [{ date, amount }] new reading only; planned: { amountPerClass, classesPerWeek, perLesson }
 */
export function forecastAmount({ remaining, total, lessons = [], planned, today = new Date() } = {}) {
  const now = new Date(today)
  const left = Math.max(0, remaining)
  const base = { remaining: left, total, percentDone: total ? Math.max(0, Math.min(100, Math.round(((total - left) / total) * 100))) : 0 }
  const dated = lessons.filter(l => l.date).sort((a, b) => new Date(a.date) - new Date(b.date))
  const first = dated[0] ? new Date(dated[0].date) : null
  const sinceFirst = first ? Math.floor((now - first) / 86400_000) : 0
  if (first && sinceFirst >= MIN_DAYS && dated.length >= MIN_LESSONS) {
    const windowDays = Math.min(WINDOW_DAYS, sinceFirst)
    const from = addDays(now, -windowDays)
    const inWindow = dated.filter(l => new Date(l.date) >= from)
    const amount = inWindow.reduce((n, l) => n + (Number(l.amount) || 0), 0)
    const perWeek = Math.round((amount / (windowDays / 7)) * 10) / 10
    const pace = { amountPerWeek: perWeek, amountPerClass: inWindow.length ? Math.round((amount / inWindow.length) * 10) / 10 : 0 }
    if (left === 0) return { ...base, enough: true, basis: 'measured', pace, finished: true, forecast: null }
    if (perWeek > 0) return { ...base, enough: true, basis: 'measured', pace, forecast: when(now, left, perWeek) }
  }
  const plan = plannedForecast({ base, left, planned, target: null, now, unitKey: 'amount' })
  if (plan) return plan
  return { ...base, enough: false, reason: first ? 'Not enough lessons yet to see a pace' : 'No lessons logged yet', readyAfter: first ? addDays(first, MIN_DAYS) : null }
}
