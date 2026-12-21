// Add-only migration: grant `schedule.cover` (give ONE class to another tutor and
// see the Cover classes page + log; services/classCover.js) to the built-in roles
// that hold it by default in config/permissions.js: admin, coordinator, qci, qcm.
// (super_admin gets it by itself on server start.) Custom roles (e.g. a head QCI
// or head QCM) get it with --roles=key1,key2, or by ticking it on the Roles page.
// Uses $addToSet, so no existing permission or customisation is removed.
// Idempotent. Dry run by default; pass --apply to write.
//
//   node scripts/migrate-add-schedule-cover-perm.mjs                    # dry run, lists every role
//   node scripts/migrate-add-schedule-cover-perm.mjs --apply
//   node scripts/migrate-add-schedule-cover-perm.mjs --apply --roles=hqci,hqcm --skip=coordinator
import 'dotenv/config'
import mongoose from 'mongoose'
import Role from '../models/Role.js'
import { DEFAULT_ROLE_PERMISSIONS } from '../config/permissions.js'

const PERM = 'schedule.cover'
const APPLY = process.argv.includes('--apply')
const list = (flag) => (process.argv.find(a => a.startsWith(`--${flag}=`)) || '').slice(flag.length + 3).split(',').map(s => s.trim()).filter(Boolean)
const SKIP = list('skip')
const EXTRA = list('roles')

await mongoose.connect(process.env.MONGODB_URI)
const host = (process.env.MONGODB_URI || '').match(/@([^/]+)/)?.[1] || (process.env.MONGODB_URI || '').match(/\/\/([^/]+)/)?.[1] || '?'
console.log(`Connected to ${host} / ${mongoose.connection.name}. Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no writes)'}\n`)

const roles = await Role.find({}).select('key name permissions').lean()
let changed = 0
for (const role of roles) {
  const has = (role.permissions || []).includes(PERM)
  const byDefault = (DEFAULT_ROLE_PERMISSIONS[role.key] || []).includes(PERM) && role.key !== 'super_admin'
  const wanted = byDefault || EXTRA.includes(role.key)
  const label = `${role.key}${role.name && role.name !== role.key ? ` (${role.name})` : ''}`
  if (has) { console.log(`HAS     ${label}`); continue }
  if (!wanted) { console.log(`-       ${label}`); continue }
  if (SKIP.includes(role.key)) { console.log(`SKIP    ${label} (--skip)`); continue }
  console.log(`${APPLY ? 'UPDATE' : 'WOULD'}  ${label}: adding ${PERM}`)
  changed++
  if (APPLY) await Role.updateOne({ _id: role._id }, { $addToSet: { permissions: PERM } })
}
const unknown = EXTRA.filter(k => !roles.some(r => r.key === k))
if (unknown.length) console.log(`\nNo role with key: ${unknown.join(', ')}`)
console.log(`\n${APPLY ? 'Applied to' : 'Would change'} ${changed} role(s).`)
if (!APPLY && changed > 0) console.log('Re-run with --apply to write these changes.')
await mongoose.disconnect()
