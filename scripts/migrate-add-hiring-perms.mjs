// Add-only migration (Phase 2 D6): grant the hiring permissions to the
// built-in roles that hold them by default in config/permissions.js —
// `hiring.read` (the Hiring board: super_admin, admin, principal, coordinator,
// qci) and `hiring.manage` (move, edit, test logins, hire: super_admin, admin,
// principal). Custom roles are left alone (grant from the Roles page). Uses
// $addToSet, so nothing is removed. Idempotent.
// Dry run by default; pass --apply to write.
//
//   node scripts/migrate-add-hiring-perms.mjs           # dry run
//   node scripts/migrate-add-hiring-perms.mjs --apply   # write
import 'dotenv/config'
import mongoose from 'mongoose'
import Role from '../models/Role.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'

const PERMS = ['hiring.read', 'hiring.manage']
const APPLY = process.argv.includes('--apply')

const host = new URL(process.env.MONGODB_URI).host
await mongoose.connect(process.env.MONGODB_URI)
console.log(`Connected to ${host} (${mongoose.connection.name}). Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no writes)'}\n`)

const roles = await Role.find({ key: { $in: Object.keys(DEFAULT_ROLE_PERMISSIONS) } }).select('key permissions').lean()
let changed = 0
for (const role of roles) {
  const wanted = (DEFAULT_ROLE_PERMISSIONS[role.key] || []).filter(p => PERMS.includes(p))
  const missing = wanted.filter(p => !(role.permissions || []).includes(p))
  if (!wanted.length) { console.log(`KEEP    ${role.key} — not by default`); continue }
  if (!missing.length) { console.log(`SKIP    ${role.key} — already has it`); continue }
  console.log(`${APPLY ? 'UPDATE' : 'WOULD'}  ${role.key} — adding [${missing.join(', ')}]`)
  changed++
  if (APPLY) await Role.updateOne({ _id: role._id }, { $addToSet: { permissions: { $each: missing } } })
}
console.log(`\n${APPLY ? 'Applied to' : 'Would change'} ${changed} role(s).`)
if (!APPLY && changed > 0) console.log('Re-run with --apply to write these changes.')
await mongoose.disconnect()
