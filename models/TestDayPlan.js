import mongoose from 'mongoose'

/**
 * One month's test day (Phase 2 D3): who tests whom on that day. Built from
 * the weekday's ClassSlots — one row per student, in their own class — by
 * the Shuffle on Assessments → Test day; edited by hand, then published.
 *
 * The test tutor JOINS the student's usual class (decided 2 Dec 2026):
 * ClassSession.tutorId never changes, so Meet links, reminders, attendance and
 * salary are untouched. "Done" is worked out when read (an Assessment for the
 * student within two days of the date), never stored.
 */
const rowSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  slotId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassSlot' },
  start: { type: String, required: true }, // 'HH:MM' PKT, from the slot
  end: { type: String, required: true },
  regularTutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile', required: true },
  testTutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' }, // unset = nobody free yet
  // Picked by hand: a re-shuffle keeps it.
  manual: { type: Boolean, default: false },
}, { _id: true })

const testDayPlanSchema = new mongoose.Schema({
  year: { type: Number, required: true },
  month: { type: Number, required: true, min: 1, max: 12 },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // the shift-day, PKT
  status: { type: String, enum: ['draft', 'published'], default: 'draft' },
  rows: [rowSchema],
  shuffledAt: { type: Date },
  publishedAt: { type: Date },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

testDayPlanSchema.index({ year: 1, month: 1 }, { unique: true })
testDayPlanSchema.index({ date: 1, status: 1 })

export default mongoose.model('TestDayPlan', testDayPlanSchema)
