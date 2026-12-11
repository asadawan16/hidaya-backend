import mongoose from 'mongoose'

const quranStart = () => ({
  surah: { type: Number, min: 1, max: 114 },
  ayah: { type: Number, min: 1 },
})

// One subject of the lesson setup. `perLesson` = lines (Qaida) or ayahs
// (Nazra, Hifz). `startAt` = when `start` was set: lessons saved before it
// never move this subject's place.
function planSubject(start) {
  return {
    on: { type: Boolean, default: false },
    perLesson: { type: Number, min: 1, max: 60 },
    start,
    startAt: { type: Date },
    // Quran only: mushaf (1 → 114), amma_first (78 → 114, then 1 → 77) or
    // reverse_surahs (114, 113, … each surah from its first ayah).
    order: { type: String, enum: ['mushaf', 'amma_first', 'reverse_surahs'] },
    updatedAt: { type: Date },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }
}

/**
 * Where one student is in their lessons — one document per student, kept up to
 * date as lessons are saved (Phase 2). It is a cache of what the lessons say,
 * so the class runner can open with "continue from" and the right revision
 * pop-ups in one read; it never holds Quran or Qaida text.
 */
const studentLessonStateSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true, unique: true },

  // The last place read — "continue from" in the lesson picker.
  quran: {
    surah: { type: Number, min: 1, max: 114 },
    ayah: { type: Number, min: 1 },
    page: { type: Number, min: 1 },
    juz: { type: Number, min: 1, max: 30 },
    at: { type: Date },
  },
  qaida: {
    lesson: { type: Number, min: 1 },
    page: { type: Number, min: 1 },
    line: { type: Number, min: 1 },
    at: { type: Date },
  },
  // Hifz's own place (Dec 2026); `quran` above is the Nazra reading.
  hifz: {
    surah: { type: Number, min: 1, max: 114 },
    ayah: { type: Number, min: 1 },
    at: { type: Date },
  },

  // The lesson setup (Dec 2026): per reading subject, how much is read per
  // lesson and where the student starts. Done by the tutor in the first class
  // (services/lessonPlan.js), changed afterwards only by `lesson.plan` holders
  // or through an approved request. `setupAt` unset = never set up.
  plan: {
    setupAt: { type: Date },
    setupBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    qaida: planSubject({
      lesson: { type: Number, min: 1 },
      page: { type: Number, min: 1 },
      line: { type: Number, min: 1 },
    }),
    nazra: planSubject(quranStart()),
    hifz: planSubject(quranStart()),
  },

  // Classes held with a structured lesson — what the pop-up rules count.
  classCount: { type: Number, default: 0, min: 0 },
  // Weak or returning students get Qaida revision lines before every lesson.
  revisionMode: { type: Boolean, default: false },

  // The parents' checklist for the start of class (wudu, namaz…), per student.
  checklist: [{ _id: false, key: { type: String, required: true, trim: true }, label: { type: String, required: true, trim: true } }],

  // classCount when each revision pop-up last came up.
  lastShown: {
    kalima: { type: Number },
    kalimaKey: { type: String, trim: true }, // which kalima, so they take turns
    ayat_ul_kursi: { type: Number },
    iman_mufassal: { type: Number },
    iman_mujmal: { type: Number },
    qaida_lines: { type: Number },
  },

  // Missed classes in a row that were the student's own absence (A8).
  missedStreak: {
    count: { type: Number, default: 0 },
    startedAt: { type: Date },
    alertedAt: { type: Date },
  },

  // Needs-attention score (A6), recomputed on lesson save and nightly.
  risk: {
    score: { type: Number, min: 0, max: 99 },
    reason: { type: String, default: '' },
    tag: { type: String, default: '' },
    signals: [{ type: String }],
    computedAt: { type: Date },
    // When the tutors were told it crossed the line; cleared when it drops back.
    alertedAt: { type: Date },
    // The office's last "Notify tutor" (Phase 2 A6): when, and who pressed it.
    lastNudge: {
      at: { type: Date },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      byName: { type: String, default: '' },
    },
  },

  // A target date to finish the Quran, for the forecast (A7).
  targetKhatmDate: { type: Date },

  // When the student's approved Hifz surahs were copied onto the revision
  // ladder (D2). Set once; removing every surah later never re-copies them.
  hifzSeededAt: { type: Date },
}, { timestamps: true })

export default mongoose.model('StudentLessonState', studentLessonStateSchema)
