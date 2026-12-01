/**
 * Letter-joining game (Phase 2, C1) — words as letter units, and scoring.
 *
 * A word is stored as its units: [{ l: <letter>, m: [<mark key>…] }]. The
 * game only knows the marks on its palette; a word with any other mark (small
 * waw, waqf signs, kashida, a space…) is not a game word. The browser builds
 * the same units from its tiles, so scoring is a plain unit-by-unit compare —
 * the server never trusts the browser's own "correct".
 */

const cp = (n) => String.fromCodePoint(n)

// key → the character the game writes. Order = the order marks are written
// after a letter (shadda first, then the vowel), so two spellings of the same
// word compose to the same string.
export const PALETTE = [
  { key: 'shadda', ch: cp(0x0651), name: 'Tashdeed' },
  { key: 'fatha', ch: cp(0x064E), name: 'Zabar' },
  { key: 'kasra', ch: cp(0x0650), name: 'Zer' },
  { key: 'damma', ch: cp(0x064F), name: 'Pesh' },
  { key: 'sukun', ch: cp(0x0652), name: 'Jazm' },
  { key: 'fathatan', ch: cp(0x064B), name: 'Do Zabar' },
  { key: 'kasratan', ch: cp(0x064D), name: 'Do Zer' },
  { key: 'dammatan', ch: cp(0x064C), name: 'Do Pesh' },
  { key: 'daggerAlif', ch: cp(0x0670), name: 'Khari Zabar' },
  { key: 'subAlif', ch: cp(0x0656), name: 'Khari Zer' },
  { key: 'invDamma', ch: cp(0x0657), name: 'Ulta Pesh' },
  { key: 'madda', ch: cp(0x0653), name: 'Madd' },
]
export const MARK_KEYS = PALETTE.map(p => p.key)
const ORDER = Object.fromEntries(PALETTE.map((p, i) => [p.key, i]))
const KEY_OF = Object.fromEntries(PALETTE.map(p => [p.ch, p.key]))
// Other code points for the same marks in IndoPak text.
KEY_OF[cp(0x06E1)] = 'sukun'  // small high dotless head of khah (IndoPak jazm)
KEY_OF[cp(0x06E4)] = 'madda'  // small high madda
const CH_OF = Object.fromEntries(PALETTE.map(p => [p.key, p.ch]))

// Letters a tile can be: Arabic letters, alif wasla, and the Urdu-script
// forms IndoPak text uses (ی ہ ے ک ھ).
const LETTER = /[ء-غف-يٱکھہیے]/

/** Units of a word, or null when it has anything the game can't build. */
export function wordUnits(text) {
  const units = []
  for (const ch of Array.from(String(text || '').trim())) {
    if (LETTER.test(ch)) { units.push({ l: ch, m: [] }); continue }
    const key = KEY_OF[ch]
    if (!key || !units.length) return null
    const u = units[units.length - 1]
    if (!u.m.includes(key)) u.m.push(key)
  }
  if (!units.length) return null
  for (const u of units) u.m.sort((a, b) => ORDER[a] - ORDER[b])
  return units
}

/** The string the game draws for some units (the browser shapes the joins). */
export function composeUnits(units) {
  return (units || []).map(u => u.l + [...(u.m || [])].sort((a, b) => ORDER[a] - ORDER[b]).map(k => CH_OF[k] || '').join('')).join('')
}

/** Clean units sent by the browser; null if they aren't letters + palette marks. */
export function cleanUnits(list) {
  if (!Array.isArray(list) || list.length > 30) return null
  const out = []
  for (const u of list) {
    const l = String(u?.l || '')
    if (Array.from(l).length !== 1 || !LETTER.test(l)) return null
    const m = Array.isArray(u?.m) ? [...new Set(u.m.map(String))] : []
    if (m.some(k => !MARK_KEYS.includes(k)) || m.length > 3) return null
    out.push({ l, m: m.sort((a, b) => ORDER[a] - ORDER[b]) })
  }
  return out
}

/**
 * Compare an answer with the word, unit by unit.
 * letterErrors: positions with the wrong letter, plus missing / extra letters.
 * harakatErrors: positions with the right letter but different marks.
 */
export function scoreAnswer(target, answer) {
  const a = answer || []
  let letterErrors = Math.abs(target.length - a.length)
  let harakatErrors = 0
  for (let i = 0; i < Math.min(target.length, a.length); i++) {
    if (target[i].l !== a[i].l) { letterErrors++; continue }
    const tm = [...target[i].m].sort().join(','), am = [...(a[i].m || [])].sort().join(',')
    if (tm !== am) harakatErrors++
  }
  return { ok: letterErrors === 0 && harakatErrors === 0, letterErrors, harakatErrors }
}
