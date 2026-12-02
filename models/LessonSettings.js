import mongoose from 'mongoose'

/**
 * How classes open and what comes up for revision (Phase 2) — a singleton
 * (key 'default'), edited on the Lesson settings page by `lesson.settings`.
 * Holds only KEYS of content (e.g. "kalimas:opening-dua"), never its text: the
 * text lives in the frontend's /content/ files.
 */

// The class opens with these, in order (Q3: HidayaLearning's opening dua, then
// Durood Ibrahim). `ref` points into the content files: <file>:<key>.
const DEFAULT_OPENING = [
  { key: 'opening_dua', label: 'Opening dua', ref: 'kalimas:opening-dua', enabled: true },
  { key: 'durood', label: 'Durood Ibrahim', ref: 'namaz:durood-ibrahim', enabled: true },
]

// Revision pop-ups before the new lesson (A4). `every` = every Nth class
// (counted per student); `who` = everyone or only students in revision mode /
// tagged weak.
const DEFAULT_POPUPS = [
  { key: 'qaida_lines', label: 'Qaida revision lines', enabled: true, every: 1, count: 3, who: 'revision' },
  { key: 'kalima', label: 'A kalima', enabled: true, every: 2, who: 'all' },
  { key: 'ayat_ul_kursi', label: 'Ayat ul Kursi', enabled: true, every: 10, who: 'all', ref: 'kalimas:ayat-ul-kursi' },
  { key: 'iman_mufassal', label: 'Iman-e-Mufassal', enabled: true, every: 15, who: 'all', ref: 'kalimas:iman-e-mufassal' },
  { key: 'iman_mujmal', label: 'Iman-e-Mujmal', enabled: true, every: 15, who: 'all', ref: 'kalimas:iman-e-mujmal' },
]

const openingStepSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true },
  ref: { type: String, trim: true, default: '' },
  enabled: { type: Boolean, default: true },
}, { _id: false })

const popupRuleSchema = new mongoose.Schema({
  key: { type: String, required: true, enum: ['qaida_lines', 'kalima', 'ayat_ul_kursi', 'iman_mufassal', 'iman_mujmal'] },
  label: { type: String, required: true, trim: true },
  enabled: { type: Boolean, default: true },
  every: { type: Number, default: 1, min: 1, max: 60 },
  count: { type: Number, min: 1, max: 6 }, // Qaida lines per pop-up
  who: { type: String, enum: ['all', 'revision'], default: 'all' },
  ref: { type: String, trim: true, default: '' },
}, { _id: false })

const lessonSettingsSchema = new mongoose.Schema({
  key: { type: String, default: 'default', unique: true },

  openingSequence: { type: [openingStepSchema], default: () => DEFAULT_OPENING.map(x => ({ ...x })) },
  popups: { type: [popupRuleSchema], default: () => DEFAULT_POPUPS.map(x => ({ ...x })) },

  // Auto-missed classes and the "missed 3 in a row" alert (A8).
  missed: {
    autoMarkAfterMinutes: { type: Number, default: 180, min: 30, max: 720 },
    streakThreshold: { type: Number, default: 3, min: 2, max: 10 },
    notifyRoles: { type: [String], default: () => ['coordinator', 'qci', 'qcm'] },
    // Off until the dry-run day has been checked with the client (plan §10.5).
    jobEnabled: { type: Boolean, default: false },
    // When it was last switched on: the job only marks classes that ended
    // after this, so switching it on never rewrites older history.
    enabledAt: { type: Date },
  },

  // Hifz revision ladder in days (D2).
  ladder: { type: [Number], default: () => [1, 2, 4, 7, 14, 30] },

  // Monthly test day (D3). Sunday is the weekly holiday (Q4); these are extra.
  testDay: {
    holidays: [{ type: String, match: /^\d{4}-\d{2}-\d{2}$/ }],
    testDueDays: { type: Number, default: 30, min: 7, max: 90 },
  },

  // Monthly parent reports (D1): drafts on the 1st only when switched on;
  // nothing is ever sent automatically (Q6).
  parentReports: {
    autoDraft: { type: Boolean, default: false },
    lang: { type: String, enum: ['en', 'ur'], default: 'en' },
    lastAutoMonth: { type: String, default: '' }, // 'YYYY-MM' the job last drafted
  },

  // The academy's printed copy (Q1): IndoPak, 16 lines a page (production
  // lessons log lines up to 16). Page numbers are typed, never computed.
  mushaf: {
    script: { type: String, enum: ['indopak', 'uthmani'], default: 'indopak' },
    linesPerPage: { type: Number, default: 16, min: 9, max: 18 },
  },

  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

lessonSettingsSchema.statics.getSettings = async function () {
  let doc = await this.findOne({ key: 'default' })
  if (!doc) {
    try {
      doc = await this.create({ key: 'default' })
    } catch (err) {
      if (err?.code !== 11000) throw err // two first requests at once
      doc = await this.findOne({ key: 'default' })
    }
  }
  return doc
}

export { DEFAULT_OPENING, DEFAULT_POPUPS }
export default mongoose.model('LessonSettings', lessonSettingsSchema)
