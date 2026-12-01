import fs from 'node:fs'
// Regenerates config/learningWordsSeed.js from the frontend's Qaida snapshot.
// Run after `npm run sync:content` in hidayah-frontend: node scripts/gen-learning-words.mjs
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { wordUnits, composeUnits } from '../utils/learningWords.js'
const here = path.dirname(fileURLToPath(import.meta.url))
const q = JSON.parse(fs.readFileSync(path.join(here, '../../hidayah-frontend/public/content/qaida.json'), 'utf8'))
const seen = new Set(); const rows = []; const skipped = {}
for (const l of q.lessons) {
  if (l.n > 16) continue
  for (const c of l.pages.flatMap(p => p.cells)) {
    const t = String(c).trim()
    if (/\s/.test(t)) { skipped[l.n] = (skipped[l.n] || 0) + 1; continue }
    const u = wordUnits(t)
    if (!u || u.length < 2) { if (u === null) skipped[l.n] = (skipped[l.n] || 0) + 1; continue }
    const a = composeUnits(u)
    if (seen.has(a)) continue
    seen.add(a); rows.push([a, l.n])
  }
}
const titles = Object.fromEntries(q.lessons.map(l => [l.n, l.title.en]))
const byLesson = {}; for (const [, n] of rows) byLesson[n] = (byLesson[n] || 0) + 1
console.log('words', rows.length, JSON.stringify(byLesson), 'skipped', JSON.stringify(skipped))
const out = `// Generated ${new Date().toISOString().slice(0, 10)} from hidayah-frontend/public/content/qaida.json
// (the HidayaLearning Noorani Qaida snapshot) by scripts/gen-learning-words.mjs — the
// letter-joining game's starting word bank: [arabic, qaida lesson]. Words with marks the
// game's palette can't build, and phrases, are left out. Regenerate; don't hand-edit.
export const QAIDA_LESSON_TITLES = ${JSON.stringify(Object.fromEntries(Object.keys(byLesson).map(n => [n, titles[n]])))}
export const LEARNING_WORDS_SEED = ${JSON.stringify(rows)}
`
fs.writeFileSync(path.join(here, '../config/learningWordsSeed.js'), out)
