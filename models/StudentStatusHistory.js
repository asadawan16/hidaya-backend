import mongoose from 'mongoose'

const studentStatusHistorySchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    required: true,
  },
  status: {
    type: String,
    enum: ['active', 'leave', 'left', 'pending'],
    required: true,
  },
  effectiveDate: { type: Date, default: Date.now },
  comment: { type: String, trim: true, default: '' },
  // Why they left (D4) — set on "left" rows only; '' elsewhere and on rows
  // from before the field until the backfill marks them `unknown`.
  reasonCode: { type: String, enum: ['', 'fees', 'timing', 'tutor', 'moved', 'finished', 'health', 'other', 'unknown'], default: '' },
  reasonNote: { type: String, trim: true, default: '' },
  changedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
}, { timestamps: true })

studentStatusHistorySchema.index({ studentId: 1, createdAt: -1 })
studentStatusHistorySchema.index({ status: 1, effectiveDate: 1 })

export default mongoose.model('StudentStatusHistory', studentStatusHistorySchema)
