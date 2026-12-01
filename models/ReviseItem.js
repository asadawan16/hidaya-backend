import mongoose from 'mongoose'

/**
 * Something one student has to go back over (Phase 2, A2): a portion where the
 * tutor marked mistakes, or one rated "Not good". It stays `open` until it has
 * been read well again; the class runner offers open items, and the risk score
 * counts them.
 */
const reviseItemSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  source: { type: String, enum: ['mistake', 'weak_rating'], required: true },
  // What to revise, by reference (same shape as LessonEntry items[].ref).
  ref: {
    kind: { type: String, enum: ['quran', 'qaida', 'item'], required: true },
    surah: Number, ayahFrom: Number, surahTo: Number, ayahTo: Number, juz: Number,
    pageFrom: Number, pageTo: Number,
    qaidaLesson: Number, qaidaPage: Number, lineFrom: Number, lineTo: Number,
    curriculumItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'CurriculumItem' },
  },
  // The marks that opened it (copies of the lesson's mistakes, so the item
  // survives the lesson being edited).
  marks: [{
    _id: false,
    verseKey: String, position: Number, qaidaLine: Number, cell: Number, unitIndex: Number,
    mark: String, kind: String, note: String,
  }],
  status: { type: String, enum: ['open', 'cleared'], default: 'open' },
  lessonEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LessonEntry' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // Times it has come up for practice since it opened.
  practised: { type: Number, default: 0 },
  clearedAt: { type: Date },
  clearedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

reviseItemSchema.index({ studentId: 1, status: 1, createdAt: -1 })
reviseItemSchema.index({ lessonEntryId: 1 })

export default mongoose.model('ReviseItem', reviseItemSchema)
