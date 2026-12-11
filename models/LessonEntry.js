import mongoose from 'mongoose'

// ── Phase 2 (schemaVersion 2): structured lessons ─────────────────────────
// Everything below is additive. Rows written before it (imported rows with
// everything in customText, free-text `ayah`) keep rendering as they did; the
// server still composes fromUnit/toUnit/ayah from `ref` so older readers and
// the mobile app see the same strings.

// What was read, by reference — never the text itself (the text is static
// files on the frontend). Quran: surah:ayah range (+ para/page as typed);
// Qaida: lesson/page/line range; item: a curriculum item (kalima, dua…).
const lessonRefSchema = new mongoose.Schema({
  kind: { type: String, enum: ['quran', 'qaida', 'item'], required: true },
  surah: { type: Number, min: 1, max: 114 },
  ayahFrom: { type: Number, min: 1 },
  // A range may run into the next surah: surahTo + ayahTo.
  surahTo: { type: Number, min: 1, max: 114 },
  ayahTo: { type: Number, min: 1 },
  juz: { type: Number, min: 1, max: 30 },
  pageFrom: { type: Number, min: 1 },
  pageTo: { type: Number, min: 1 },
  qaidaLesson: { type: Number, min: 1 },
  qaidaPage: { type: Number, min: 1 },
  lineFrom: { type: Number, min: 1 },
  lineTo: { type: Number, min: 1 },
}, { _id: false })

// One mistake the tutor tapped: a word (verseKey + 1-based position) or a
// Qaida cell, and optionally the letter-unit inside it (`unitIndex`, from
// src/lib/arabic decomposeWord) and what was wrong with it.
const mistakeSchema = new mongoose.Schema({
  verseKey: { type: String, trim: true }, // "2:255"
  position: { type: Number, min: 1 },     // word position in the ayah
  qaidaLesson: { type: Number },
  qaidaPage: { type: Number },
  qaidaLine: { type: Number },
  cell: { type: Number, min: 0 },         // cell index on the Qaida line
  unitIndex: { type: Number, min: 0 },    // letter-unit inside the word
  mark: { type: String, trim: true, default: '' }, // the letter/harakat as shown, e.g. "دً"
  kind: { type: String, enum: ['letter', 'harakat', 'madd', 'tajweed', 'memory'], default: 'letter' },
  note: { type: String, trim: true, default: '' },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { _id: true })

// Weakest first: "weakest part" and "Good or better" read the order.
// not_learnt (Dec 2026): the student could not read it at all.
export const LESSON_QUALITY = ['not_learnt', 'not_good', 'normal', 'good', 'excellent', 'superb']
// A portion graded this weak is read again in the next class.
export const WEAK_QUALITY = ['not_learnt', 'not_good']
export const LESSON_SUBJECTS = ['qaida', 'nazra', 'hifz']

const lessonItemSchema = new mongoose.Schema({
  // Required for the classic rows; a structured row (`ref`) may stand alone.
  curriculumItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CurriculumItem',
    required: function () { return !this.ref?.kind },
  },
  // Human-readable coverage strings — composed on the client from the structured
  // fields below and kept for backward-compatible display of older entries.
  fromUnit: { type: String, trim: true, default: '' },
  toUnit: { type: String, trim: true, default: '' },
  // Structured coverage (all optional — a single page, a single line, or a single
  // ayah reference is valid; nothing is mandatory). Page is bounded by the item's
  // meta.totalPages (Quran para) or meta.lineCount (Qaida page) on the client.
  fromPage: { type: Number, min: 1 },
  fromLine: { type: Number, min: 1 },
  toPage: { type: Number, min: 1 },
  toLine: { type: Number, min: 1 },
  // Free-text ayah / surah reference, e.g. "Al-Baqarah 1-5" — optional.
  ayah: { type: String, trim: true, default: '' },
  // Hifz portion type for this item: sabaq (new), sabqi (recent revision),
  // manzil (old revision). Empty for non-Hifz or unspecified.
  portion: { type: String, enum: ['', 'new', 'sabqi', 'manzil'], default: '' },
  // Phase 2
  ref: { type: lessonRefSchema, default: undefined },
  words: { type: Number, min: 0 },              // server-computed from ref
  quality: { type: String, enum: [...LESSON_QUALITY, ''], default: '' },
  repeat: { type: Boolean },                    // server: this portion was read before
  fromRevise: { type: Boolean },                // added back from "Still to revise" (revision, not new)
  // Dec 2026: which reading subject this portion belongs to (its own
  // continue-from and lesson setup), and the tutor's "Repeat next class".
  subject: { type: String, enum: ['', ...LESSON_SUBJECTS] },
  repeatNext: { type: Boolean },
  mistakes: { type: [mistakeSchema], default: undefined },
}, { _id: true })

// The class's opening, checklist and revision pop-ups (A3/A4).
const openingSchema = new mongoose.Schema({
  dua: { type: Boolean, default: false },
  durood: { type: Boolean, default: false },
}, { _id: false })
const checkSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true },
  label: { type: String, trim: true, default: '' },
  done: { type: Boolean, default: false },
}, { _id: false })
const popupSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true }, // qaida_lines | kalima | ayat_ul_kursi | iman_mufassal | iman_mujmal
  ref: { type: lessonRefSchema, default: undefined },
  contentKey: { type: String, trim: true, default: '' }, // e.g. kalima-tayyab
  result: { type: String, enum: ['good', 'weak', 'skipped', ''], default: '' },
}, { _id: false })

const lessonEntrySchema = new mongoose.Schema({
  sessionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClassSession',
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
  classStart: { type: String, default: '' },
  classEnd: { type: String, default: '' },
  kind: {
    type: String,
    enum: ['daily', 'revision'],
    default: 'daily',
  },
  items: [lessonItemSchema],
  customText: { type: String, trim: true, default: '' },
  notes: { type: String, trim: true, default: '' },
  // Phase 2 — absent on older rows.
  schemaVersion: { type: Number },
  wordsRead: { type: Number, min: 0 },
  quality: { type: String, enum: [...LESSON_QUALITY, ''] },
  opening: { type: openingSchema, default: undefined },
  checklist: { type: [checkSchema], default: undefined },
  popups: { type: [popupSchema], default: undefined },
  // Hifz revision heard in this class (D2): surah + the ladder's grade.
  hifzRevision: {
    type: [{ _id: false, n: { type: Number, min: 1, max: 114 }, grade: { type: String, enum: ['weak', 'pass', 'strong'] } }],
    default: undefined,
  },
  // Older lessons read again in this class (Dec 2026): the portion ladder's
  // key and the grade, plus `recent` for one of the last three lessons.
  portionRevision: {
    type: [{ _id: false, key: { type: String, trim: true }, grade: { type: String, enum: ['weak', 'pass', 'strong'] }, recent: { type: Boolean } }],
    default: undefined,
  },
}, { timestamps: true })

lessonEntrySchema.index({ studentId: 1, date: -1 })
lessonEntrySchema.index({ tutorId: 1, date: -1 })
lessonEntrySchema.index({ sessionId: 1 })

export default mongoose.model('LessonEntry', lessonEntrySchema)
