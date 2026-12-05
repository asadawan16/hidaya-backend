import mongoose from 'mongoose'

/**
 * One go at the letter-joining game (Phase 2, C1): a student's practice or
 * timed round from the portal, or a test taken through its link. Scored on
 * the server; `perWord` keeps what went wrong (letters vs harakat).
 */
const learningAttemptSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  testId: { type: mongoose.Schema.Types.ObjectId, ref: 'LearningTest' },
  mode: { type: String, enum: ['practice', 'timed', 'test'], required: true },
  status: { type: String, enum: ['started', 'finished'], default: 'finished' },
  startedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date },
  timeMs: { type: Number, min: 0 },
  late: { type: Boolean },
  total: { type: Number, default: 0 },
  correct: { type: Number, default: 0 },
  score: { type: Number, min: 0, max: 100 },
  letterErrors: { type: Number, default: 0 },
  harakatErrors: { type: Number, default: 0 },
  perWord: [{
    _id: false,
    wordId: { type: mongoose.Schema.Types.ObjectId, ref: 'LearningWord' },
    arabic: { type: String },
    answer: { type: String },
    ok: { type: Boolean },
    letterErrors: { type: Number },
    harakatErrors: { type: Number },
    timeMs: { type: Number },
    hinted: { type: Boolean },
  }],
}, { timestamps: true })

learningAttemptSchema.index({ studentId: 1, createdAt: -1 })
learningAttemptSchema.index({ testId: 1 })
// At most one open try per test link, so a double tap on Start can't use two.
learningAttemptSchema.index({ testId: 1 }, { name: 'one_open_try', unique: true, partialFilterExpression: { status: 'started', testId: { $exists: true } } })

export default mongoose.model('LearningAttempt', learningAttemptSchema)
