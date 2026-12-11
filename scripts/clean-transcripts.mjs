// Remove class transcript lines that speech recognition got wrong (Dec 2026).
// Before the classroom-ai fix, Whisper guessed a new language for every short
// chunk and wrote Urdu classes as Spanish, Icelandic, Russian… or invented
// lines on silence ("Субтитры создавал…", "موسیقی"). The audio is never kept,
// so these lines can't be redone: this deletes them, fixes each call's line
// count, and lets the after-class summary be written again from what is left
// (only for calls that lost lines; the summary job picks them up within 24 h
// of the class ending).
//
// Kept: Urdu, English and Arabic lines (or no language recorded) in Urdu/Arabic
// or Latin script. Dropped: any other language, mostly other scripts, and the
// known made-up lines. The same rules as classroom-ai/classroom_ai/logic.py.
//
//   node scripts/clean-transcripts.mjs                dry run (counts + examples)
//   node scripts/clean-transcripts.mjs --apply        delete and fix counts/summaries
//   --since 2026-12-11                                only lines on/after that day (UTC)
import 'dotenv/config'
import mongoose from 'mongoose'
import ClassTranscriptLine from '../models/ClassTranscriptLine.js'
import ClassCall from '../models/ClassCall.js'

const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const sinceArg = argv[argv.indexOf('--since') + 1]
const since = argv.includes('--since') && sinceArg ? new Date(`${sinceArg}T00:00:00Z`) : null

const ALLOWED = new Set(['', 'ur', 'urdu', 'en', 'english', 'ar', 'arabic'])
const BITS = ['subtitles by', 'amara.org', 'субтитры', 'редактор субтитров', 'thanks for watching', 'please subscribe', 'اشترك في القناة', 'ترجمة نانسي', 'سبسکرائب']
const NOISE = new Set(['موسیقی', '[موسیقی]', '(موسیقی)', 'music', '[music]', '(music)', 'تالیاں', 'ہنسی', 'thank you', 'you', 'bye', 'شكرا', 'شكراً'])

function scriptOk(t) {
  const letters = [...t].filter(c => /\p{L}/u.test(c))
  if (!letters.length) return false
  const good = letters.filter(c => c <= 'ɏ' || (c >= '؀' && c <= 'ۿ') || (c >= 'ݐ' && c <= 'ݿ') || (c >= 'ﭐ' && c <= '﻿')).length
  return good / letters.length >= 0.8
}

export function unreadable(line) {
  const t = String(line.text || '').trim()
  const low = t.toLowerCase()
  if (!t) return 'empty'
  if (!ALLOWED.has(String(line.lang || '').toLowerCase())) return `language ${line.lang}`
  if (NOISE.has(low.replace(/^[\s.!۔]+|[\s.!۔]+$/g, ''))) return 'noise'
  if ((low.startsWith('ترجمہ') || low.startsWith('ترجمه')) && t.split(/\s+/).length <= 4) return 'credit'
  if (BITS.some(b => low.includes(b))) return 'made up'
  if (!scriptOk(t)) return 'wrong script'
  return ''
}

await mongoose.connect(process.env.MONGODB_URI)
const { host, name } = mongoose.connection
console.log(`Database: ${host}/${name}${APPLY ? '' : '  (dry run: add --apply to delete)'}`)

const q = since ? { at: { $gte: since } } : {}
const lines = await ClassTranscriptLine.find(q).select('_id callId text lang').lean()
const bad = []
const why = {}
for (const l of lines) {
  const r = unreadable(l)
  if (r) { bad.push(l); const k = r.startsWith('language') ? 'other language' : r; why[k] = (why[k] || 0) + 1 }
}
const perCall = new Map()
for (const l of bad) perCall.set(String(l.callId), (perCall.get(String(l.callId)) || 0) + 1)
console.log(`Lines: ${lines.length}, unreadable: ${bad.length} in ${perCall.size} class(es)`, why)
for (const l of bad.slice(0, 8)) console.log(`  drop [${l.lang}] ${l.text.slice(0, 80)}`)
const kept = lines.filter(l => !unreadable(l)).slice(0, 5)
for (const l of kept) console.log(`  keep [${l.lang}] ${l.text.slice(0, 80)}`)

if (APPLY && bad.length) {
  const res = await ClassTranscriptLine.deleteMany({ _id: { $in: bad.map(l => l._id) } })
  let resummarised = 0
  for (const [callId, n] of perCall) {
    await ClassCall.updateOne({ _id: callId }, { $inc: { transcriptLines: -n } })
    // Written from the bad lines: let the summary job write it again.
    const r = await ClassCall.updateOne({ _id: callId, status: 'ended', 'summary.status': { $in: ['ready', 'failed', 'skipped'] } }, { $set: { 'summary.status': '' } })
    resummarised += r.modifiedCount
  }
  console.log(`Deleted ${res.deletedCount} line(s); ${resummarised} summary(ies) will be written again.`)
}
await mongoose.disconnect()
