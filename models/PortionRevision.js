import mongoose from 'mongoose'

/**
 * One finished lesson portion (a Qaida page's lines, a stretch of ayahs) on a
 * student's revision ladder (Dec 2026 feedback: revision for every student,
 * not only Hifz). The last three lessons are read again in every class; older
 * ones come back on the ladder (LessonSettings.ladder days) until they are read
 * Strong at the top rung, then they graduate. Hifz keeps its surah ladder
 * (RevisionItem). Dates are PKT days 'YYYY-MM-DD'. Rules in services/lessonPlan.js.
 */
const portionRevisionSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  subject: { type: String, enum: ['qaida', 'nazra'], required: true },
  // "q:2:5-2:9" / "k:4:2:1-4" — the same portion is one item, however often read.
  key: { type: String, required: true, trim: true },
  ref: { type: mongoose.Schema.Types.Mixed, required: true },
  rung: { type: Number, default: 0, min: 0, max: 20 },
  due: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  lastHeard: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  timesHeard: { type: Number, default: 0 },
  lastGrade: { type: String, enum: ['', 'weak', 'pass', 'strong'], default: '' },
  graduatedAt: { type: Date },
  // The lesson that first read it, and the one that last graded it (a re-log never steps twice).
  sourceEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LessonEntry' },
  lastEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LessonEntry' },
}, { timestamps: true })

portionRevisionSchema.index({ studentId: 1, key: 1 }, { unique: true })
portionRevisionSchema.index({ studentId: 1, graduatedAt: 1, due: 1 })

export default mongoose.model('PortionRevision', portionRevisionSchema)
