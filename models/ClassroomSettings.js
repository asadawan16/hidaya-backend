import mongoose from 'mongoose'

// The video classroom's settings — a singleton (key 'default'), edited on Live
// Classroom → Settings by `classroom.manage`. Every feature switch here only
// matters if the feature is ENTITLED (config/classroom.js, CLASSROOM_FEATURES);
// a switch for an unpaid feature is stored but never read.
// ClassroomSettings.getSettings() creates the document on first use.
const classroomSettingsSchema = new mongoose.Schema({
  key: { type: String, default: 'default', unique: true },

  // Master switch for the classroom itself.
  enabled: { type: Boolean, default: false },

  // Who teaches in the classroom: a pilot group of tutors, or everyone. Tutors
  // outside it keep their Meet links and are never touched by the classroom jobs.
  rollout: { type: String, enum: ['pilot', 'all'], default: 'pilot' },
  pilotTutorIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile' }],

  // Disaster recovery: ON sends every class back to its Google Meet link (the
  // video server has a problem). Nothing else changes: the pilot list, the Meet
  // links and the student's /my-class link stay as they are, and switching it
  // OFF brings the classroom back. services/classroom.js#tutorInRollout reads it,
  // so every "is this class in the classroom?" answer follows it.
  meetBackup: {
    on: { type: Boolean, default: false },
    changedAt: Date,
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },

  // The join window around a class.
  joinEarlyMinutes: { type: Number, default: 10, min: 0, max: 60 },
  closeAfterMinutes: { type: Number, default: 20, min: 0, max: 120 },

  // Waiting room: who has to be admitted by the tutor.
  //   links    — anyone joining from a /my-class link (no login)   ← default
  //   everyone — link joiners AND logged-in student accounts
  //   off      — nobody waits
  lobby: { type: String, enum: ['links', 'everyone', 'off'], default: 'links' },

  videoQuality: { type: String, enum: ['saver', 'standard', 'hd'], default: 'saver' }, // saver since 16 Dec 2026: many tutors share one office line

  // Class chat: phone numbers typed into it are hidden (utils/phoneMask.js).
  chat: {
    enabled: { type: Boolean, default: true },
  },

  attendance: {
    enabled: { type: Boolean, default: true },
    lateAfterMinutes: { type: Number, default: 5, min: 1, max: 30 },
    missedAfterMinutes: { type: Number, default: 15, min: 3, max: 60 },
    tutorLateMinutes: { type: Number, default: 5, min: 1, max: 30 },
  },

  // The Live Classroom board and quality-control listening.
  monitor: {
    // A listener who doesn't touch the mouse/keyboard for this long is asked
    // "Still listening?" and signed out of the class a minute later.
    idleMinutes: { type: Number, default: 5, min: 1, max: 30 },
    // The board's siren sounds once a student has waited this long with no tutor.
    sirenAfterMinutes: { type: Number, default: 0, min: 0, max: 30 },
  },

  // A listener speaking to the tutor alone (the student hears nothing).
  whisper: {
    enabled: { type: Boolean, default: true },
  },

  silenceAlert: {
    enabled: { type: Boolean, default: true },
    minutes: { type: Number, default: 3, min: 1, max: 20 },
    nudgeTutor: { type: Boolean, default: false },
  },

  cryAlert: {
    enabled: { type: Boolean, default: true },
    sensitivity: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
  },

  talkTime: {
    enabled: { type: Boolean, default: true },
  },

  transcript: {
    enabled: { type: Boolean, default: true },
    liveCaptions: { type: Boolean, default: false },
    // Tutors can open their own class reports (transcript included).
    tutorsSeeOwn: { type: Boolean, default: true },
  },

  summary: {
    enabled: { type: Boolean, default: true },
  },

  // Class audio recordings (Dec 2026): the AI worker mixes the tutor's and the
  // student's microphones and uploads one file per class to storage
  // (config/recordingStore.js). Off until switched on; deleted after
  // retentionDays (services/classRecordings.js#purgeExpiredRecordings).
  recording: {
    enabled: { type: Boolean, default: false },
    retentionDays: { type: Number, default: 30, min: 1, max: 30 },
  },

  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

classroomSettingsSchema.statics.getSettings = async function () {
  let doc = await this.findOne({ key: 'default' })
  if (!doc) {
    try {
      doc = await this.create({ key: 'default' })
    } catch (err) {
      // Two first requests at once: the unique key let one through.
      if (err?.code !== 11000) throw err
      doc = await this.findOne({ key: 'default' })
    }
  }
  return doc
}

export default mongoose.model('ClassroomSettings', classroomSettingsSchema)
