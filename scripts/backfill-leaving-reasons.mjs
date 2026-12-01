// Backfill (Phase 2 D4): status-history rows that moved a student to "left"
// before leaving reasons existed get reasonCode `unknown`, so the retention
// report can count them. Only touches left rows with no reason; idempotent.
// Dry run by default; pass --apply to write.
//
//   node scripts/backfill-leaving-reasons.mjs           # dry run
//   node scripts/backfill-leaving-reasons.mjs --apply   # write
import 'dotenv/config'
import mongoose from 'mongoose'
import StudentStatusHistory from '../models/StudentStatusHistory.js'

const APPLY = process.argv.includes('--apply')
const host = new URL(process.env.MONGODB_URI).host
await mongoose.connect(process.env.MONGODB_URI)
console.log(`Connected to ${host} (${mongoose.connection.name}). Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no writes)'}\n`)

const filter = { status: 'left', $or: [{ reasonCode: { $exists: false } }, { reasonCode: '' }] }
const n = await StudentStatusHistory.countDocuments(filter)
console.log(`${n} "left" row(s) without a reason${APPLY ? '' : ' would be marked unknown'}.`)
if (APPLY && n) {
  const r = await StudentStatusHistory.updateMany(filter, { $set: { reasonCode: 'unknown' } })
  console.log(`Marked ${r.modifiedCount} row(s) unknown.`)
} else if (n) console.log('Re-run with --apply to write.')
await mongoose.disconnect()
