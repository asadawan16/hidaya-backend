// Add-only migration: grant the video classroom permissions to the built-in
// roles that hold them by default in config/permissions.js:
//   super_admin, admin                         classroom.monitor + classroom.manage
//   principal, coordinator, qci, qcm           classroom.monitor
// (super_admin also gets them by itself on server start.)
// Tutors and students need no permission to join their own classes.
// Uses $addToSet, so no existing permission or customisation is removed.
// Idempotent. Dry run by default; pass --apply to write.
//
//   node scripts/migrate-add-classroom-perms.mjs                 # dry run
//   node scripts/migrate-add-classroom-perms.mjs --apply         # write
//   node scripts/migrate-add-classroom-perms.mjs --apply --skip=qcm,coordinator
//
// Nothing shows in the portal until the classroom is paid for and switched on
// (CLASSROOM_FEATURES on the backend host, then Live Classroom → Settings).
import 'dotenv/config'
import mongoose from 'mongoose'
import Role from '../models/Role.js'
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS } from '../config/permissions.js'

const CLASSROOM = PERMISSIONS.classroom
const APPLY = process.argv.includes('--apply')
const SKIP = (process.argv.find(a => a.startsWith('--skip=')) || '').slice(7).split(',').map(s => s.trim()).filter(Boolean)

await mongoose.connect(process.env.MONGODB_URI)
const host = (process.env.MONGODB_URI || '').match(/@([^/]+)/)?.[1] || '?'
console.log(`Connected to ${host} / ${mongoose.connection.name}. Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no writes)'}\n`)

const roles = await Role.find({ key: { $in: Object.keys(DEFAULT_ROLE_PERMISSIONS) } }).select('key permissions').lean()
let changed = 0

for (const role of roles) {
  if (SKIP.includes(role.key)) { console.log(`SKIP    ${role.key} — left out (--skip)`); continue }
  const wanted = (DEFAULT_ROLE_PERMISSIONS[role.key] || []).filter(p => CLASSROOM.includes(p))
  const missing = wanted.filter(p => !(role.permissions || []).includes(p))
  if (!wanted.length) { console.log(`KEEP    ${role.key} — no classroom permissions by default`); continue }
  if (!missing.length) { console.log(`SKIP    ${role.key} — already has ${wanted.join(', ')}`); continue }
  console.log(`${APPLY ? 'UPDATE' : 'WOULD'}  ${role.key} — adding [${missing.join(', ')}]`)
  changed++
  if (APPLY) await Role.updateOne({ _id: role._id }, { $addToSet: { permissions: { $each: missing } } })
}

console.log(`\n${APPLY ? 'Applied to' : 'Would change'} ${changed} role(s).`)
if (!APPLY && changed > 0) console.log('Re-run with --apply to write these changes.')

await mongoose.disconnect()
