import { SURAH_NAMES } from './quranIndex.js'

/**
 * A curriculum label → surah number ("Surah Yaseen" → 36, "Surah Al-Lail" → 92).
 * Production's Hifz items are named by hand in many spellings, so names are
 * compared loosely (no "surah", "al-", apostrophes, doubled letters or
 * vowels after the first letter), plus the academy's own names that differ
 * from the standard ones. Returns 0 when unsure — callers skip those.
 */

const ALIASES = {
  yaseen: 36, yasin: 36, rahman: 55, mulk: 67, waqiah: 56, waqia: 56, muzammil: 73, muzzammil: 73,
  kahf: 18, taubah: 9, tauba: 9, tawbah: 9, lail: 92, layl: 92, inshirah: 94, sharh: 94, alamnashrah: 94,
  lahab: 111, masad: 111, maun: 107, quraish: 106, quraysh: 106, naziat: 79, nazia: 79, mutaffifin: 83,
  inshiqaq: 84, takathur: 102, humazah: 104, kafirun: 109, kafiroon: 109, ikhlas: 112, falaq: 113, nas: 114,
  fatiha: 1, fatihah: 1, baqarah: 2, baqara: 2, imran: 3, aleimran: 3, nisa: 4, maidah: 5, maida: 5, anam: 6,
  araf: 7, anfal: 8, yunus: 10, naba: 78, abasa: 80, takwir: 81, infitar: 82, buruj: 85, tariq: 86, ala: 87,
  ghashiyah: 88, fajr: 89, balad: 90, shams: 91, duha: 93, tin: 95, alaq: 96, qadr: 97, bayyinah: 98,
  zalzalah: 99, zilzal: 99, adiyat: 100, qariah: 101, asr: 103, fil: 105, kawthar: 108, kausar: 108, nasr: 110,
  sajdah: 32, dukhan: 44, hashr: 59, jumuah: 62, jumua: 62, munafiqun: 63, hujurat: 49, qaf: 50, saba: 34,
}

const squash = (s) => String(s || '')
  .toLowerCase()
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/\b(surah|surat|sura|soorah|para)\b/g, '')
  .replace(/['’`ʿʾ]/g, '')
  .replace(/\b(al|an|ar|as|at|ash|ad|adh|az|ath)[- ]/g, '')
  .replace(/[^a-z]/g, '')
const loose = (s) => s.replace(/(.)\1+/g, '$1').replace(/(?!^)[aeiouy]/g, '')

const STANDARD = SURAH_NAMES.map(([, en], i) => ({ n: i + 1, k: squash(en), l: loose(squash(en)) }))

export function surahFromLabel(label) {
  const k = squash(label)
  if (!k) return 0
  if (ALIASES[k]) return ALIASES[k]
  const exact = STANDARD.find(s => s.k === k)
  if (exact) return exact.n
  const l = loose(k)
  const byLoose = STANDARD.filter(s => s.l === l)
  if (byLoose.length === 1) return byLoose[0].n
  for (const [a, n] of Object.entries(ALIASES)) if (loose(a) === l) return n
  return 0
}

export const surahName = (n) => SURAH_NAMES[n - 1]?.[1] || `Surah ${n}`
