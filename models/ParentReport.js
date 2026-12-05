import mongoose from 'mongoose'

/**
 * One student's monthly report for their parents (Phase 2 D1). Built from the
 * month's numbers (`data`, a snapshot taken when drafted), written by the AI
 * (or a plain fallback when no AI is available), checked by the tutor,
 * approved by the office, then sent BY HAND (Q6: never automatically) — for
 * now as a PDF from the phone, so "sent" is recorded when someone says so.
 *
 * status: draft → edited (a person changed the text) → approved → sent.
 */
const LANGS = ['en', 'ur']

const bodySchema = new mongoose.Schema({
  summary: { type: String, default: '', maxlength: 2000 },
  strengths: { type: [String], default: [] },
  improve: { type: [String], default: [] },
  homeTips: { type: [String], default: [] },
}, { _id: false })

const parentReportSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  year: { type: Number, required: true },
  month: { type: Number, required: true, min: 1, max: 12 },
  lang: { type: String, enum: LANGS, default: 'en' },
  status: { type: String, enum: ['draft', 'edited', 'approved', 'sent'], default: 'draft' },
  // The tutor who checks it: most classes held that month, else the student's current tutor.
  tutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' },

  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  body: { type: bodySchema, default: () => ({}) },

  ai: {
    status: { type: String, enum: ['pending', 'working', 'ready', 'failed', 'off'], default: 'pending' },
    provider: { type: String, default: '' },
    error: { type: String, default: '' },
    at: { type: Date },
    // The AI said "busy": still pending, but not asked again before this time.
    retryAfter: { type: Date },
    // Stamped when a drain claims it; the answer is kept only while it matches,
    // so a report drafted again meanwhile never gets the older answer.
    requestId: { type: String },
    // What the AI wrote, kept even after people edit the body.
    body: { type: bodySchema },
  },

  editedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  editedAt: { type: Date },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  approvedAt: { type: Date },
  sentVia: [{
    _id: false,
    channel: { type: String, enum: ['whatsapp_phone', 'whatsapp', 'other'], default: 'whatsapp_phone' },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, default: Date.now },
    note: { type: String, default: '' },
  }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

parentReportSchema.index({ studentId: 1, year: 1, month: 1 }, { unique: true })
parentReportSchema.index({ year: 1, month: 1, status: 1 })
parentReportSchema.index({ 'ai.status': 1 })

export { LANGS }
export default mongoose.model('ParentReport', parentReportSchema)
