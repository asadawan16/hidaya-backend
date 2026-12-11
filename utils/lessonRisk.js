/**
 * Needs attention (Phase 2, A6): who is quietly slipping. Ported from the
 * Unity Hifz Tracker's rules/risk.ts. A pure function — every flag states
 * its reason in words, so the tutor or coordinator can act on it.
 *
 * Signals, each with a score; the strongest counts in full and the rest a
 * quarter, capped at 99:
 *   • mistakes per lesson rising (last 3 lessons against the earlier half)
 *   • the same portion read again and again
 *   • Hifz revision overdue (D2 — `revisionDebtDays`, 0 until it exists)
 *   • ≥ 2 of the last 5 classes missed (the student's own absences only)
 *   • ≥ 2 "Not good" in the last 5 lessons
 *   • ≥ 3 words / portions still to practise (open revise items)
 */

export const ATTENTION_THRESHOLD = 45

const average = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * @param {object} input
 * @param {Array<{ mistakes: number, quality?: string, repeat?: boolean }>} input.lessons
 *        structured lessons, OLDEST first (the last ten are used); `repeat` =
 *        the lesson read nothing new (revision — Hifz sabqi/manzil, revise
 *        items, revision lessons — is left out by the caller, studentRisk.js)
 * @param {Array<{ missed: boolean }>} input.classes  classes held or missed by the
 *        student, OLDEST first (excused misses left out); the last five are used
 * @param {number} input.openRevise  open revise items
 * @param {number} [input.revisionDebtDays]  Hifz revision overdue, in days (D2)
 * @returns {{ score: number, reason: string, tag: string, tone: string, signals: string[] }}
 */
export function computeRisk({ lessons = [], classes = [], openRevise = 0, revisionDebtDays = 0 } = {}) {
  const recentLessons = lessons.slice(-10)
  const marks = recentLessons.map(l => Number(l.mistakes) || 0)
  const signals = []

  // Mistakes rising: the last three lessons against the first half.
  if (marks.length >= 6) {
    const before = average(marks.slice(0, Math.ceil(marks.length / 2)))
    const now = average(marks.slice(-3))
    if (now - before >= 1.2) {
      signals.push({
        score: 40 + (now - before) * 18,
        reason: `Mistakes per lesson up ${Math.round(before)} → ${Math.round(now)}`,
        tag: `${Math.round(now)} mistakes`,
      })
    }
  }

  // The same portion read again with nothing new: not moving on.
  const last5 = recentLessons.slice(-5)
  const repeats = last5.filter(l => l.repeat).length
  if (repeats >= 3) {
    signals.push({
      score: 30 + repeats * 10,
      reason: `Same portion read again in ${repeats} of the last ${last5.length} lessons`,
      tag: `${repeats} repeats`,
    })
  }

  // Hifz revision debt (D2).
  if (revisionDebtDays >= 3) {
    signals.push({
      score: 25 + Math.min(60, revisionDebtDays * 1.8),
      reason: `Hifz revision ${plural(revisionDebtDays, 'day')} overdue`,
      tag: `${revisionDebtDays}d overdue`,
    })
  }

  // Absences in the last five classes.
  const recent = classes.slice(-5)
  const absences = recent.filter(c => c.missed).length
  if (absences >= 2) {
    signals.push({
      score: 30 + absences * 12,
      reason: `Missed ${absences} of the last ${recent.length} classes`,
      tag: `${absences} absent`,
    })
  }

  // "Not good" more than once lately.
  const weak = last5.filter(l => l.quality === 'not_good' || l.quality === 'not_learnt').length
  if (weak >= 2) {
    signals.push({
      score: 30 + weak * 14,
      reason: `Rated Not good in ${weak} of the last ${last5.length} lessons`,
      tag: `${weak} weak`,
    })
  }

  // Words still to practise piling up.
  if (openRevise >= 3) {
    signals.push({
      score: 20 + openRevise * 4,
      reason: `${openRevise} words or portions still to practise`,
      tag: `${openRevise} to practise`,
    })
  }

  if (!signals.length) {
    const last = recentLessons[recentLessons.length - 1]
    // A new student has no history: say so, rather than calling an empty week clean.
    if (!last) return { score: 8, reason: 'No lessons yet', tag: 'New', tone: 'good', signals: [] }
    const clean = marks.slice(-4).every(m => m <= 1)
    return {
      score: Math.min(40, 8 + (Number(last.mistakes) || 0) * 3),
      reason: clean ? 'Reading cleanly' : 'Steady',
      tag: clean ? 'Clean' : 'Steady',
      tone: 'good',
      signals: [],
    }
  }

  signals.sort((a, b) => b.score - a.score)
  const score = Math.min(99, Math.round(signals.reduce((sum, s, i) => sum + s.score * (i === 0 ? 1 : 0.25), 0)))
  const top = signals[0]
  return {
    score,
    reason: top.reason,
    tag: top.tag,
    tone: score >= 70 ? 'high' : score >= ATTENTION_THRESHOLD ? 'watch' : '',
    signals: signals.map(s => s.reason),
  }
}
