/*
 * "Did a phone number come up in this class?" The academy's rule: tutors never
 * ask for or give out phone numbers, WhatsApp or other personal contact (all
 * contact with a family goes through the office). The classroom checks the
 * class chat and the live transcript with these pure functions and warns the
 * admins and the tutor's QC person (services/classroom.js#raiseContactWarning).
 *
 * Three things count:
 *   - a phone number written with digits (utils/phoneMask.js decides what a
 *     number is; counting "1 2 3 4 5 6 7", ayah runs "255 256 257", years and
 *     dates are left alone here)
 *   - a phone number read out in words, six or more in a row ("zero three zero
 *     zero…", "sifar teen sau…", "صفر تین…")
 *   - a request or offer: "your number", "phone number", "WhatsApp", "call me",
 *     "mera number", "number bhej do", "میرا نمبر", "واٹس ایپ", "رابطہ"…
 *
 * A bare "number" / "نمبر" is NOT enough on purpose: Quran classes say "page
 * number", "sabaq number do", "سبق نمبر" all the time, and "نمبر" also means
 * marks. It has to be someone's number, or a number being asked for or sent.
 */
import { findPhoneNumbers, maskPhoneNumbers } from './phoneMask.js'

// ── Digits ─────────────────────────────────────────────────────────────────

const toLatin = (s) => String(s)
  .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
  .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))

/** Each value one more (or one less) than the last: counting, an ayah run. */
function isCountingRun(values) {
  if (values.length < 3) return false
  const up = values.every((v, i) => i === 0 || v === values[i - 1] + 1)
  const down = values.every((v, i) => i === 0 || v === values[i - 1] - 1)
  return up || down
}

/** A digit run phoneMask calls a number, but that is plainly not a phone number. */
function notAPhone(match) {
  const latin = toLatin(match)
  const digits = latin.replace(/\D/g, '')
  if (/^(\d)\1+$/.test(digits)) return true // 0000000
  if (isCountingRun(digits.split('').map(Number)) && digits.length <= 10) return true // 1234567
  const groups = latin.split(/[^\d]+/).filter(Boolean)
  if (groups.length > 1) {
    const nums = groups.map(Number)
    if (isCountingRun(nums)) return true // 255 256 257
    if (nums.every(n => n >= 1900 && n <= 2099)) return true // 2025 2026
    // A date with spaces or slashes: 2026 12 12, 12 12 2026
    if (groups.length === 3 && (/^(19|20)\d\d$/.test(groups[0]) || /^(19|20)\d\d$/.test(groups[2])) && groups.every(g => g.length <= 4) && groups.filter(g => g.length <= 2).length === 2) return true
  }
  return false
}

/** The first phone number written with digits, or ''. */
export function phoneNumberIn(text) {
  return findPhoneNumbers(text).find(m => !notAPhone(m)) || ''
}

// ── Numbers read out in words ──────────────────────────────────────────────

const DIGIT_WORDS = new Map(Object.entries({
  // English
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  // Roman Urdu
  sifar: 0, sifr: 0, ek: 1, aik: 1, ik: 1, do: 2, teen: 3, tin: 3, char: 4, chaar: 4, chār: 4,
  panch: 5, paanch: 5, panj: 5, chay: 6, che: 6, chhe: 6, chhay: 6, chey: 6, chah: 6,
  saat: 7, sat: 7, aath: 8, aat: 8, ath: 8, nau: 9, nao: 9, no: 9,
  // Urdu
  'صفر': 0, 'ایک': 1, 'دو': 2, 'تین': 3, 'چار': 4, 'پانچ': 5, 'چھ': 6, 'چھے': 6, 'سات': 7, 'آٹھ': 8, 'نو': 9,
}))
// Words that belong inside a spoken number without being a digit themselves.
const JOINERS = new Set(['double', 'triple', 'hundred', 'thousand', 'sau', 'so', 'hazar', 'hazaar', 'سو', 'ہزار', 'ڈبل', 'ٹرپل'])

/** Six or more number words in a row that read like a phone number, or ''. */
export function spokenNumberIn(text) {
  const tokens = String(text || '').toLowerCase().split(/[\s,.;:!?،۔\-–—()"']+/).filter(Boolean)
  let run = []
  const check = () => {
    const values = run.filter(t => DIGIT_WORDS.has(t)).map(t => DIGIT_WORDS.get(t))
    const found = run.length >= 6 && values.length >= 5 && new Set(values).size >= 3 && !isCountingRun(values)
    const words = run.join(' ')
    run = []
    return found ? words : ''
  }
  for (const t of tokens) {
    if (DIGIT_WORDS.has(t) || JOINERS.has(t)) { run.push(t); continue }
    const hit = check()
    if (hit) return hit
  }
  return check()
}

// ── Asking for, or giving, contact ─────────────────────────────────────────

const POSSESSIVE = String.raw`(?:your|ur|yr|my|his|her|their|mum'?s|mom'?s|mother'?s|dad'?s|father'?s|parents'?|ammi'?s|abbu'?s|personal|private|home|direct)`
const KIND = String.raw`(?:phone|mobile|cell|cellphone|whats\s?app|contact|telephone|landline)`
const NUMBER = String.raw`(?:number|numbr|nmbr|no\.|num)`
const NAME_AFTER_CALL = String.raw`(?:teacher|ustad\w*|ustaz\w*|ustadh\w*|sir|miss|madam|ma'?am|mam|aunty|auntie|apa|baji|bhai|uncle|bro|brother|sister|mr|mrs|ms|by|as|when|if|after\s+class)`
const ROMAN_POSS = String.raw`(?:mera|meri|mere|apna|apni|apne|aapka|aap\s+ka|aap\s+ki|ap\s+ka|apka|tumhara|tumhari|tera|teri|ammi\s+ka|ammi\s+ki|ami\s+ka|abbu\s+ka|abbu\s+ki|abu\s+ka|papa\s+ka|mama\s+ka|ghar\s+ka|unka|un\s+ka|in\s+ka)`
const ROMAN_NUMBER = String.raw`(?:number|numbr|nmbr|namber|nomber)`
const ROMAN_SEND = String.raw`(?:de|dein|den|dain|dijiye|dijye|dedo|de\s+do|de\s+dein|dena|bhej\w*|send|share|likh\w*|bata\w*|chahiye|chaiye|milega|mil\s+sakta)`

const ENGLISH = [
  new RegExp(String.raw`\b${POSSESSIVE}\s+(?:${KIND}\s+)?${NUMBER}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b${KIND}\s+${NUMBER}(?=\W|$)`, 'i'),
  /\bwhats\s?app\b/i,
  /\bwhatsap\b/i,
  new RegExp(String.raw`\b(?:call|phone|ring)\s+me\b(?!\s+${NAME_AFTER_CALL}\b)`, 'i'),
  /\b(?:text|message|msg|sms|dm)\s+me\s+(?:on|at)\b/i,
  /\bgive\s+me\s+a\s+(?:call|ring)\b/i,
  /\b(?:give|send|share)\s+(?:me\s+)?(?:the|a)\s+(?:phone\s+|mobile\s+|contact\s+)?number\b/i,
  /\bcontact\s+(?:me|details|info)\b/i,
  /\bprivate(?:ly)?\s+(?:class|classes|lesson|lessons|tuition|tutoring|teaching)\b/i,
  /\boutside\s+(?:the\s+)?academy\b/i,
  /\bpay\s+me\s+directly\b/i,
  /\btelegram\b/i,
  /\b(?:your|my)\s+(?:email|e-mail|instagram|insta|facebook|snapchat|tiktok)\b/i,
]

const ROMAN = [
  new RegExp(String.raw`\b${ROMAN_POSS}\s+(?:phone\s+|mobile\s+|whats\s?app\s+|contact\s+)?${ROMAN_NUMBER}\b`, 'i'),
  /\bmujhe\s+(?:call|phone|fone|message|msg|whats\s?app)\b/i,
  /\bmujh\s+se\s+ra+bi?ta\b/i,
  /\bra+bi?ta\s+(?:number|no|karein|karen|karna|karo|kar\s+lena)\b/i,
]

// Urdu script: substrings (\b does not work on Arabic letters).
const URDU = [
  'میرا نمبر', 'میری نمبر', 'اپنا نمبر', 'آپ کا نمبر', 'اپ کا نمبر', 'تمہارا نمبر', 'تیرا نمبر',
  'امی کا نمبر', 'ابو کا نمبر', 'گھر کا نمبر', 'فون نمبر', 'موبائل نمبر', 'رابطہ نمبر', 'رابطے کا نمبر',
  'واٹس ایپ', 'واٹس اپ', 'وٹس ایپ', 'وٹس اپ', 'واٹساپ',
  'مجھے کال', 'مجھے فون', 'مجھ سے رابطہ',
]
// "رابطہ" (contact) on its own counts too, unless it is the office or the academy.
const URDU_CONTACT = /رابط[ہے]/
const OFFICE_NEAR = /(آفس|دفتر|اکیڈمی|انتظامیہ|office|academy)/i

// "number bhej do" / "نمبر بھیج دیں" is a number being asked for or sent,
// unless it is the page, lesson or ayah number ("page number batao").
const ROMAN_SEND_RE = new RegExp(String.raw`\b${ROMAN_NUMBER}\s+${ROMAN_SEND}\b`, 'gi')
const URDU_SEND_RE = /نمبر\s*(?:دیں|دے|دو|دیجیے|دیجئے|بھیج|چاہیے|شیئر|بتا|لکھ)/g
const LESSON_WORD = /(?:^|[\s,.;:!?،۔])(?:page|pg|safha|safa|safah|sabaq|sabak|lesson|line|satar|ayat|ayah|aayat|surah|surat|sura|para|juz|roll|takhti|question|sawal|class|test|exam|marks|صفحہ|صفحے|سبق|آیت|آیات|لائن|سطر|پارہ|پارے|سورہ|سورت|رول|تختی|سوال|ٹیسٹ)\s*$/i

function sendNotLesson(s, re) {
  for (const m of s.matchAll(re)) {
    if (!LESSON_WORD.test(s.slice(Math.max(0, m.index - 20), m.index))) return m[0]
  }
  return ''
}

/** The contact request or offer in the text, as found, or ''. */
export function contactRequestIn(text) {
  const s = String(text || '').replace(/[’‘`]/g, "'")
  for (const re of [...ENGLISH, ...ROMAN]) {
    const m = s.match(re)
    if (m) return m[0]
  }
  const sent = sendNotLesson(s, ROMAN_SEND_RE) || sendNotLesson(s, URDU_SEND_RE)
  if (sent) return sent
  for (const p of URDU) if (s.includes(p)) return p
  const m = s.match(URDU_CONTACT)
  if (m) {
    const before = s.slice(Math.max(0, m.index - 30), m.index)
    if (!OFFICE_NEAR.test(before)) return m[0]
  }
  return ''
}

/**
 * Is there a phone-number concern in this text? → { reason, match } or null.
 *   reason: 'number' (digits) · 'spoken_number' (words) · 'request' (asking / offering)
 */
export function findContactConcern(text) {
  if (!text || !String(text).trim()) return null
  const num = phoneNumberIn(text)
  if (num) return { reason: 'number', match: num }
  const spoken = spokenNumberIn(text)
  if (spoken) return { reason: 'spoken_number', match: spoken }
  const req = contactRequestIn(text)
  if (req) return { reason: 'request', match: req }
  return null
}

// ── Quotes ─────────────────────────────────────────────────────────────────

/** What goes on the alert: the line, numbers hidden, one line, ≤ 300 characters. */
export function cleanQuote(text, max = 300) {
  const one = maskPhoneNumbers(String(text || '')).replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1).trim()}…` : one
}

/** Lower case, letters and digits only (any script), single spaces. */
export function normalizeForMatch(text) {
  return toLatin(String(text || ''))
    .toLowerCase()
    .replace(/\[number hidden\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

// Longest common subsequence of two word lists (the quote is short: ≤ ~40 words).
function lcs(a, b) {
  let prev = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    prev = cur
  }
  return prev[b.length]
}

/**
 * Does the AI's quote really appear (roughly) in the transcript? Speech
 * recognition and the model's own tidying change a word here and there, so a
 * close match is enough: the quote as a whole, or 80% of its words in order
 * within one line (or two lines running on). An invented quote fails.
 * `text` is the transcript, one line per row.
 */
export function quoteInText(quote, text) {
  const q = normalizeForMatch(quote)
  if (!q) return false
  const rows = String(text || '').split(/\n+/).map(normalizeForMatch).filter(Boolean)
  if (!rows.length) return false
  if (rows.join(' ').includes(q)) return true
  const words = q.split(' ').slice(0, 60)
  if (words.length < 3) return false
  for (let i = 0; i < rows.length; i++) {
    const window = `${rows[i]} ${rows[i + 1] || ''}`.trim().split(' ')
    if (lcs(words, window) / words.length >= 0.8) return true
  }
  return false
}

/** Two alert quotes about the same thing (one inside the other, or mostly the same words). */
export function sameConcern(a, b) {
  const x = normalizeForMatch(a).replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim()
  const y = normalizeForMatch(b).replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!x || !y) return false
  if (x.includes(y) || y.includes(x)) return true
  const xw = new Set(x.split(' ')), yw = new Set(y.split(' '))
  const shared = [...xw].filter(w => yw.has(w)).length
  return shared / Math.min(xw.size, yw.size) >= 0.7
}
