import mongoose from 'mongoose'

const classSessionSchema = new mongoose.Schema({
  slotId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClassSlot',
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    required: true,
  },
  tutorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TutorProfile',
    required: true,
  },
  date: { type: Date, required: true },
  scheduledStart: { type: String, required: true },
  scheduledEnd: { type: String, required: true },
  status: {
    type: String,
    enum: ['scheduled', 'started', 'completed', 'missed'],
    default: 'scheduled',
  },
  tutorStartedAt: { type: Date },
  actualStudentJoinTime: { type: Date },
  computedDuration: { type: Number },
  attendance: {
    type: String,
    enum: ['on_time', 'late', 'no_show', ''],
    default: '',
  },
  autoEndedAt: { type: Date },
  // Ended by the auto-complete job (ran >50 min) rather than by the tutor.
  autoCompleted: { type: Boolean, default: false },
  // Completed without lesson details (auto-completed or force-completed by oversight)
  // — the tutor is prompted to log the lesson afterwards. Cleared once a lesson is logged.
  needsLessonLog: { type: Boolean, default: false },
  lessonEntryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'LessonEntry',
  },
  notes: { type: String, trim: true, default: '' },
  // Who marked the class missed: the tutor, the video classroom (student never
  // joined — reopened if they turn up late), a job, or oversight. Absent on
  // classes that were never missed and on rows from before the field.
  missedBy: { type: String, enum: ['tutor', 'classroom', 'job', 'oversight'] },
  // Dec 2026: when the classroom told the monitors the tutor hadn't joined (sent once).
  classroomTutorAbsentAt: { type: Date },
  // Phase 2 (A8): why it was missed — only `student_absent` counts against the
  // student — and whether a job marked it rather than a person.
  missedReason: { type: String, enum: ['student_absent', 'tutor_absent', 'not_started', 'student_leave'] },
  autoMissed: { type: Boolean },
  // Phase 2 (D3): a monthly test day class, taught by another tutor.
  testDay: { type: Boolean },
  originalTutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' },
  // Phase 2 (A3): the subject the tutor opened the class with.
  lessonChoice: { type: String, trim: true },
  // Times carry the daylight-saving hour — see ClassSlot.dstShifted.
  dstShifted: { type: Boolean, default: false },
}, { timestamps: true })

classSessionSchema.index({ date: 1, tutorId: 1 })
classSessionSchema.index({ date: 1, studentId: 1 })
classSessionSchema.index({ status: 1 })
classSessionSchema.index({ tutorId: 1, status: 1 })

export default mongoose.model('ClassSession', classSessionSchema)
