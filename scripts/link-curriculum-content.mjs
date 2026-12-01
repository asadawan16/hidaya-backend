// Phase 2, Stage 2: link the existing curriculum to the lesson content files
// (Quran/Qaida/duas/kalimas/namaz snapshotted from HidayaLearning into
// hidayah-frontend/public/content by `npm run sync:content`).
//
// For each kalima / namaz / dua item that clearly matches a piece of content it
// sets meta.contentRef ("kalimas:kalima-tayyab"), meta.arabic and
// meta.wordCount — so reading it counts towards the day's words and the class
// runner can show its text. It NEVER renames, deletes or re-orders an item,
// and leaves an item alone when the match is not certain (listed at the end).
// It also adds one "Ahadith" section (track `ahadith`) if the track is empty,
// for the admins to fill from the Curriculum page.
//
// Idempotent. Dry run by default; --apply writes. Reads the content from the
// frontend folder next to this repo, or --content <folder>.
//
//   node scripts/link-curriculum-content.mjs
//   node scripts/link-curriculum-content.mjs --apply
import 'dotenv/config'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import mongoose from 'mongoose'
import CurriculumItem from '../models/CurriculumItem.js'

const APPLY = process.argv.includes('--apply')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const argContent = process.argv.indexOf('--content')
const CONTENT = argContent > 0 ? process.argv[argContent + 1] : path.resolve(HERE, '..', '..', 'hidayah-frontend', 'public', 'content')

const read = async (f) => JSON.parse(await fs.readFile(path.join(CONTENT, f), 'utf8'))
const kalimas = await read('kalimas.json')
const namaz = await read('namaz.json')
const duas = await read('duas.json')

// Words in an Arabic text: whitespace-separated runs that contain a letter
// (a stray pause sign or ﷺ on its own is not a word to read).
export function arabicWords(text) {
  return String(text || '').split(/\s+/).filter(w => /[ء-يٱ-ۓ]/.test(w)).length
}

// Normalise an English label for matching: lower case, letters only, common
// spelling variants folded together.
const FOLD = [
  [/astaghfar/g, 'istighfar'], [/radde?\s*kufr/g, 'radd e kufr'], [/eman/g, 'iman'], [/mufassil/g, 'mufassal'],
  [/mujmil/g, 'mujmal'], [/takbeer/g, 'takbir'], [/tahreema/g, 'tahrimah'], [/\bsana\b/g, 'thana'],
  [/taawwuz/g, 'taawwudh'], [/sajdah/g, 'sujood'], [/jalsah/g, 'jalsa'], [/attahiyat/g, 'tashahhud'],
  [/dua after durood/g, 'dua masura'], [/surah fatiha/g, 'fatihah'],
]
const norm = (s) => {
  let t = String(s || '').toLowerCase().replace(/[’'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
  for (const [re, to] of FOLD) t = t.replace(re, to)
  return t.replace(/\s+/g, ' ')
}

// Explicit maps where names differ too much to match safely.
const KALIMA_BY_NUMBER = { 1: 'kalima-tayyab', 2: 'kalima-shahadat', 3: 'kalima-tamjeed', 4: 'kalima-tawheed', 5: 'kalima-istighfar', 6: 'kalima-radd-e-kufr' }
const KALIMA_BY_NAME = { 'ayat ul kursi': 'ayat-ul-kursi', 'iman e mufassal': 'iman-e-mufassal', 'iman e mujmal': 'iman-e-mujmal' }
const NAMAZ_BY_NAME = {
  niyyah: 'niyyah', 'takbir e tahrimah': 'takbir-tahrimah', thana: 'thana', taawwudh: 'taawwudh-tasmiyah', tasmiyah: 'taawwudh-tasmiyah',
  fatihah: 'fatihah', ruku: 'ruku', qawmah: 'qawmah', sujood: 'sujood', jalsa: 'jalsa', tashahhud: 'tashahhud',
  'durood ibrahim': 'durood-ibrahim', 'dua masura': 'dua-masura', salam: 'salam', 'dua e qunoot': 'dua-e-qunoot',
}

function kalimaKeyFor(label) {
  const n = norm(label)
  const num = n.match(/^kalima (\d)/)
  if (num) return KALIMA_BY_NUMBER[num[1]] || null
  return KALIMA_BY_NAME[n] || null
}

// Duas: match the item's English label to exactly one dua title (ignoring
// "Dua #N —" prefixes and "dua for/of"). Ambiguous or no match → skip.
const duaTitle = (s) => norm(s).replace(/^dua \d+ /, '').replace(/^(dua|du a)( (for|of|when|at|on))? /, '').replace(/ dua$/, '')
const duaIndex = new Map()
for (const d of duas) {
  if (!d.arabic) continue
  const k = duaTitle(d.title.en)
  duaIndex.set(k, duaIndex.has(k) ? null : d) // null = ambiguous
}

const host = new URL(process.env.MONGODB_URI).host
await mongoose.connect(process.env.MONGODB_URI)
console.log(`Connected to ${host} (${mongoose.connection.name}). Content: ${CONTENT}. Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no writes)'}\n`)

const items = await CurriculumItem.find({ track: { $in: ['kalima', 'namaz', 'dua'] } }).lean()
const plan = []
const unsure = []
for (const it of items) {
  let ref = null, content = null
  if (it.track === 'kalima') {
    const key = kalimaKeyFor(it.label)
    content = key && kalimas.find(k => k.key === key)
    if (content) ref = `kalimas:${key}`
  } else if (it.track === 'namaz') {
    const key = NAMAZ_BY_NAME[norm(it.label)]
    content = key && namaz.find(n => n.key === key)
    if (content) ref = `namaz:${key}`
  } else if (it.track === 'dua' && it.type === 'dua') {
    const d = duaIndex.get(duaTitle(it.label))
    if (d) { content = d; ref = `duas:${d.key}` }
  }
  if (!ref) { if (it.type !== 'section' && it.type !== 'concept') unsure.push(`${it.track}: ${it.label}`); continue }
  const wordCount = arabicWords(content.arabic)
  const same = it.meta?.contentRef === ref && it.meta?.wordCount === wordCount && it.meta?.arabic === content.arabic
  if (same) continue
  plan.push({ id: it._id, label: it.label, ref, wordCount, arabic: content.arabic })
}

for (const p of plan) console.log(`${APPLY ? 'LINK ' : 'WOULD'}  ${p.label.padEnd(34)} → ${p.ref} (${p.wordCount} words)`)
if (APPLY) {
  for (const p of plan) {
    await CurriculumItem.updateOne({ _id: p.id }, { $set: { 'meta.contentRef': p.ref, 'meta.wordCount': p.wordCount, 'meta.arabic': p.arabic } })
  }
}

const ahadith = await CurriculumItem.countDocuments({ track: 'ahadith' })
if (!ahadith) {
  console.log(`\n${APPLY ? 'ADD  ' : 'WOULD'}  Ahadith section (track ahadith) — fill it from the Curriculum page`)
  if (APPLY) await CurriculumItem.create({ track: 'ahadith', type: 'section', label: 'Ahadith', order: 0 })
}

console.log(`\n${APPLY ? 'Linked' : 'Would link'} ${plan.length} item(s). Left alone (no certain match): ${unsure.length}`)
for (const u of unsure.slice(0, 80)) console.log('   -', u)
if (!APPLY && (plan.length || !ahadith)) console.log('\nRe-run with --apply to write.')
await mongoose.disconnect()
