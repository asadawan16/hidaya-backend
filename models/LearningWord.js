import mongoose from 'mongoose'

/**
 * One word of the letter-joining game (Phase 2, C1). `units` are its letters
 * and their harakat (utils/learningWords.js); `arabic` is those units written
 * out, so it is unique per spelling. Qaida words are copied in once from
 * config/learningWordsSeed.js (they are switched off, never deleted); admins
 * add their own.
 */
const learningWordSchema = new mongoose.Schema({
  arabic: { type: String, required: true, trim: true, unique: true },
  units: {
    type: [{ _id: false, l: { type: String, required: true }, m: [{ type: String }] }],
    validate: v => Array.isArray(v) && v.length >= 1 && v.length <= 30,
  },
  qaidaLesson: { type: Number, min: 1, max: 30 },
  hint: { type: String, trim: true, default: '' },
  active: { type: Boolean, default: true },
  source: { type: String, enum: ['qaida', 'admin'], default: 'admin' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

learningWordSchema.index({ active: 1, qaidaLesson: 1 })

export default mongoose.model('LearningWord', learningWordSchema)
