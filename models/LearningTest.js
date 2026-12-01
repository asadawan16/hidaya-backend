import mongoose from 'mongoose'

/**
 * A letter-joining test sent to one student as a link (Phase 2, C1):
 * /test/<token>, no login, like /my-class/<roll>. The token is the credential.
 * The words are fixed when it is made, so every attempt is the same test.
 */
const learningTestSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  title: { type: String, trim: true, default: '' },
  wordIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'LearningWord' }],
  lessons: [{ type: Number }],
  // 0 = no time limit.
  timeLimitSec: { type: Number, default: 0, min: 0, max: 3600 },
  attemptsAllowed: { type: Number, default: 1, min: 1, max: 10 },
  attemptsUsed: { type: Number, default: 0, min: 0 },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  bestScore: { type: Number },
  lastAttemptAt: { type: Date },
}, { timestamps: true })

learningTestSchema.index({ studentId: 1, createdAt: -1 })

export default mongoose.model('LearningTest', learningTestSchema)
