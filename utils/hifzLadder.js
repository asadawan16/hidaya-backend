/**
 * Hifz revision ladder (Phase 2, D2) — ported from the Unity Hifz Tracker's
 * rules/ladder.ts. A memorised surah comes back after 1, 2, 4, 7, 14 and 30
 * days (`LessonSettings.ladder`). Excellent / Superb moves it up a rung, Good /
 * Normal keeps it, Not good sends it straight back to daily (rung 0). The
 * ladder proposes; the teacher can override any due date. Pure functions;
 * dates are 'YYYY-MM-DD' (PKT days).
 */

export const DEFAULT_LADDER = [1, 2, 4, 7, 14, 30]
export const GRADES = ['weak', 'pass', 'strong']
export const OVERRIDES = ['today', 'tomorrow', 'daily', 'ladder']

const DAY = 86400_000
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
/** Whole days from b to a (positive when a is later). */
export const diffDays = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY)

/** The lesson's quality → the ladder's grade. */
export function gradeOf(quality) {
  if (quality === 'excellent' || quality === 'superb') return 'strong'
  if (quality === 'not_good' || quality === 'not_learnt') return 'weak'
  return 'pass'
}

const interval = (rung, ladder) => ladder[Math.min(Math.max(0, rung), ladder.length - 1)] ?? 1

export function nextRung(rung, grade, ladder = DEFAULT_LADDER) {
  if (grade === 'weak') return 0
  if (grade === 'strong') return Math.min(ladder.length - 1, rung + 1)
  return rung
}

/** The item after it was heard today with this grade. */
export function applyGrade(item, grade, today, ladder = DEFAULT_LADDER) {
  const rung = nextRung(item.rung || 0, grade, ladder)
  const s = item.strength ?? 0.7
  const strength = grade === 'strong' ? Math.min(1, s + 0.12) : grade === 'pass' ? Math.min(1, s + 0.04) : Math.max(0.2, s - 0.25)
  return { rung, lastHeard: today, due: addDays(today, interval(rung, ladder)), strength: Number(strength.toFixed(2)), override: '' }
}

/** A surah just memorised starts on the first rung. */
export function newItem(today, ladder = DEFAULT_LADDER) {
  return { rung: 0, lastHeard: today, due: addDays(today, interval(0, ladder)), strength: 0.7 }
}

/** The teacher's one-tap override of a due date. */
export function override(item, how, today, ladder = DEFAULT_LADDER) {
  switch (how) {
    case 'today': return { due: today, override: 'today' }
    case 'tomorrow': return { due: addDays(today, 1), override: 'tomorrow' }
    case 'daily': return { rung: 0, due: today, override: 'daily' }
    // Back to the ladder: lastHeard + the rung's gap, but never in the past — a
    // surah copied in with an old approval date as lastHeard must not come back
    // weeks overdue (that debt would be invented, and it feeds the risk score).
    case 'ladder': {
      const due = addDays(item.lastHeard || today, interval(item.rung || 0, ladder))
      return { due: due < today ? today : due, override: '' }
    }
    default: return {}
  }
}

export const overdueDays = (item, today) => Math.max(0, diffDays(today, item.due))
export const isDue = (item, today) => diffDays(today, item.due) >= 0

/** Revision debt: the oldest overdue item, in days. */
export const revisionDebt = (items, today) => items.reduce((m, r) => Math.max(m, overdueDays(r, today)), 0)
