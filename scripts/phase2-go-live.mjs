// Phase 2 go-live: every data step the production database needs, in order,
// so none is forgotten on the day. Run it AFTER the Phase 2 code is live on
// Render (feature/video-classroom merged to main): the live portal checks role
// permissions against its own list, so adding Phase 2 permissions before the
// new code is deployed would make the Roles page refuse to save those roles.
//
//   node scripts/phase2-go-live.mjs            # dry run: prints what each step would change
//   node scripts/phase2-go-live.mjs --apply    # writes
//
// Each step is its own idempotent script (dry run by default), so running this
// twice changes nothing the second time. The database host is printed first —
// check it before --apply. Deliberately NOT included:
//   - migrate-add-whatsapp-chat-perms.mjs (WhatsApp stays locked to the super admin)
//   - anything that switches a feature on (classroom = CLASSROOM_FEATURES on Render;
//     auto-missed classes and parent-report auto-draft = Lesson settings, with the client)
import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const APPLY = process.argv.includes('--apply')
const here = path.dirname(fileURLToPath(import.meta.url))

const STEPS = [
  ['Lesson settings permission (super admin, admin, principal)', 'migrate-add-lesson-settings-perms.mjs'],
  ['Letter game permissions', 'migrate-add-learning-perms.mjs'],
  ['Hiring permissions', 'migrate-add-hiring-perms.mjs'],
  ['Video classroom permissions', 'migrate-add-classroom-perms.mjs'],
  ['Old "left" students get the reason "unknown"', 'backfill-leaving-reasons.mjs'],
  ['Link kalima / dua / namaz curriculum items to the lesson content', 'link-curriculum-content.mjs'],
]

const host = (() => { try { return new URL(String(process.env.MONGODB_URI).replace('mongodb+srv://', 'https://').replace('mongodb://', 'http://')).host } catch { return '(unreadable MONGODB_URI)' } })()
console.log(`Database: ${host}`)
console.log(APPLY ? 'Mode: APPLY — writing changes\n' : 'Mode: dry run — nothing is written (add --apply to write)\n')

let failed = 0
for (const [i, [label, file]] of STEPS.entries()) {
  console.log(`── ${i + 1}/${STEPS.length} ${label} (${file})`)
  const r = spawnSync(process.execPath, [path.join(here, file), ...(APPLY ? ['--apply'] : [])], { stdio: 'inherit', env: process.env })
  if (r.status !== 0) { failed++; console.log(`   ✗ exited with ${r.status}`) }
  console.log('')
}
console.log(failed ? `${failed} step(s) failed — fix and run again (finished steps are no-ops).` : APPLY ? 'All steps applied.' : 'Dry run finished. Re-run with --apply to write.')
process.exit(failed ? 1 : 0)
