import mongoose from 'mongoose'

/**
 * A tutor asking to change how much a student reads per lesson (Dec 2026),
 * e.g. 5 → 8 ayahs. Any `lesson.plan` holder approves or rejects it; on
 * approval the student's setup changes and the next lesson uses it, carrying
 * on from where the student is.
 */
const lessonPlanRequestSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  subject: { type: String, enum: ['qaida', 'nazra', 'hifz'], required: true },
  from: { type: Number, min: 0 },
  to: { type: Number, min: 1, max: 60, required: true },
  reason: { type: String, trim: true, default: '' },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  tutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' },
  decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  decidedAt: { type: Date },
  note: { type: String, trim: true, default: '' },
}, { timestamps: true })

lessonPlanRequestSchema.index({ status: 1, createdAt: -1 })
lessonPlanRequestSchema.index({ studentId: 1, createdAt: -1 })

export default mongoose.model('LessonPlanRequest', lessonPlanRequestSchema)
