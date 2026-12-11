import mongoose from 'mongoose'

/**
 * Someone applying to teach (Phase 2, D6) — one card on the Hiring board.
 * Stages run applied → review → interview → training → test → documents →
 * hired (or rejected at any point). "Stuck" is worked out when read: days in
 * the stage past its threshold (controllers/portalHiringController.js).
 */
export const HIRING_STAGES = ['applied', 'review', 'interview', 'training', 'test', 'documents', 'hired', 'rejected']

const tutorApplicationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  email: { type: String, trim: true, lowercase: true, default: '' },
  phone: { type: String, trim: true, default: '' },
  city: { type: String, trim: true, default: '' },
  country: { type: String, trim: true, default: '' },
  gender: { type: String, enum: ['', 'male', 'female'], default: '' },
  qualifications: { type: String, trim: true, default: '' },
  experienceYears: { type: Number, min: 0, max: 60 },
  subjects: [{ type: String, enum: ['qaida', 'nazra', 'hifz', 'tajweed', 'islamic_studies', 'arabic', 'english'] }],
  availability: { type: String, trim: true, default: '' },
  cvUrl: { type: String, trim: true, default: '' },
  about: { type: String, trim: true, default: '' },
  source: { type: String, enum: ['careers', 'manual'], default: 'careers' },

  stage: { type: String, enum: HIRING_STAGES, default: 'applied' },
  stageEnteredAt: { type: Date, default: Date.now },
  stageHistory: [{
    _id: false,
    stage: { type: String, enum: HIRING_STAGES },
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    note: { type: String, trim: true, default: '' },
  }],
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  interview: {
    at: { type: Date },
    notes: { type: String, trim: true, default: '' },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  documents: [{
    name: { type: String, trim: true },
    key: { type: String, trim: true },
    uploadedAt: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }],
  testResults: [{
    kind: { type: String, enum: ['recitation', 'teaching', 'english', 'other'], default: 'other' },
    score: { type: Number, min: 0, max: 100 },
    note: { type: String, trim: true, default: '' },
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }],
  notes: { type: String, trim: true, default: '' },
  rejectedReason: { type: String, trim: true, default: '' },
  // An account under the `candidate` role (English Coach only) for the test stage.
  candidateUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  hiredTutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' },
  // When the hiring managers were told the candidate finished their English
  // training (services/hiringTraining.js) — once per card.
  trainingDoneAt: { type: Date },
}, { timestamps: true })

tutorApplicationSchema.index({ stage: 1, stageEnteredAt: 1 })
tutorApplicationSchema.index({ email: 1 })
tutorApplicationSchema.index({ candidateUserId: 1 }, { sparse: true })

export default mongoose.model('TutorApplication', tutorApplicationSchema)
