import mongoose from 'mongoose'

/**
 * One memorised surah on a Hifz student's revision ladder (Phase 2, D2).
 * Dates are PKT days 'YYYY-MM-DD'. Rules in utils/hifzLadder.js; created when
 * a Hifz surah is approved, from older approvals the first time the student's
 * revision is opened, or by hand.
 */
const revisionItemSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  unit: { type: String, enum: ['surah'], default: 'surah' },
  n: { type: Number, required: true, min: 1, max: 114 },
  rung: { type: Number, default: 0, min: 0, max: 20 },
  lastHeard: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  due: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  strength: { type: Number, default: 0.7, min: 0, max: 1 },
  // The teacher's last override (today | tomorrow | daily), '' when on the ladder.
  override: { type: String, enum: ['', 'today', 'tomorrow', 'daily'], default: '' },
  overriddenBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  source: { type: String, enum: ['permanent', 'lesson', 'manual', 'seed'], default: 'manual' },
  timesHeard: { type: Number, default: 0 },
  lastGrade: { type: String, enum: ['', 'weak', 'pass', 'strong'], default: '' },
  // The lesson that last moved it, so re-logging that lesson doesn't step it twice.
  lastEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LessonEntry' },
}, { timestamps: true })

revisionItemSchema.index({ studentId: 1, unit: 1, n: 1 }, { unique: true })
revisionItemSchema.index({ studentId: 1, due: 1 })

export default mongoose.model('RevisionItem', revisionItemSchema)
