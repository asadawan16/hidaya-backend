import mongoose from 'mongoose'

/**
 * One class session's video call — the room `cls_<sessionId>` on the media
 * server. Created at the first join, finished when the room closes. Holds what
 * the classroom saw: who was in and when (attendance), what the AI noticed
 * (alerts, talk time), and the summary. The transcript lines live in
 * ClassTranscriptLine (one document each — a long class can have hundreds).
 *
 * `features` is a snapshot taken when the call was created, so changing a
 * setting mid-class never half-applies to a class in progress.
 */

const intervalSchema = new mongoose.Schema({
  joinedAt: { type: Date, required: true },
  leftAt: { type: Date },
  // Why it closed, when we know: 'idle' = a listener signed out for not moving
  // the pointer (QC activity counts these); 'removed' = taken out of the class.
  leftReason: { type: String, enum: ['idle', 'removed'] },
  // How they were in this time: a listener can listen hidden one visit and
  // join visibly the next, so QC minutes and the tutor's report go by this.
  hidden: { type: Boolean },
  // Came in through the waiting room: attended only from `admittedAt` on.
  waiting: { type: Boolean },
  admittedAt: { type: Date },
}, { _id: false })

const participantSchema = new mongoose.Schema({
  identity: { type: String, required: true },
  kind: { type: String, enum: ['tutor', 'student', 'observer', 'tester', 'other'], required: true },
  name: { type: String, default: '' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // How they came in: the portal (logged in) or a /my-class link.
  via: { type: String, enum: ['portal', 'link', ''], default: '' },
  hidden: { type: Boolean, default: false },
  // Waiting room: set when the tutor (or an observer) let them in. Null while
  // waiting; a participant who never needed admitting has it set at join.
  admittedAt: { type: Date },
  admittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // Signed out for being idle, or removed: their old token no longer works in
  // the room's own calls. Cleared when they join again.
  removedAt: { type: Date },
  intervals: [intervalSchema],
}, { _id: false })

const alertSchema = new mongoose.Schema({
  kind: { type: String, enum: ['crying', 'teacher_silent', 'tutor_late', 'student_absent', 'student_left', 'contact_number', 'tutor_absent'], required: true },
  at: { type: Date, required: true },
  identity: { type: String, default: '' },
  score: { type: Number },
  // Seconds the condition had lasted when the alert fired (silence, waiting…).
  durationSec: { type: Number },
  note: { type: String, default: '' },
  // contact_number (a phone number came up): where it was seen and who said it.
  // The quote is in `note`, numbers hidden.
  source: { type: String, enum: ['chat', 'transcript', 'review'] },
  who: { type: String, enum: ['tutor', 'student', 'other'] },
  resolvedAt: { type: Date },
  // The first acknowledgement (kept for older readers)…
  ackAt: { type: Date },
  ackBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // …and everyone's: an alert stays on each monitor's board until THEY have
  // seen it, so one person's "Seen" never hides it from the others.
  acks: [{ _id: false, by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, at: Date }],
})

// `id` is the browser's key for a message; the schema's own id virtual is off
// so the stored field wins.
const chatSchema = new mongoose.Schema({
  id: String, from: String, name: String, kind: String, text: String, at: Date, masked: Boolean,
}, { _id: false, id: false })

const classCallSchema = new mongoose.Schema({
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassSession', required: true, unique: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  tutorId: { type: mongoose.Schema.Types.ObjectId, ref: 'TutorProfile', required: true },
  roomName: { type: String, required: true, unique: true },

  // waiting = created, nobody both-in yet · live = someone is in · ended = room closed
  status: { type: String, enum: ['waiting', 'live', 'ended'], default: 'waiting' },
  startedAt: { type: Date },
  endedAt: { type: Date },
  endedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  // Copies of the class time, so the board and reports never need the session.
  scheduledAt: { type: Date },
  scheduledEndAt: { type: Date },

  features: { type: mongoose.Schema.Types.Mixed, default: {} },

  participants: [participantSchema],
  tutorFirstJoinedAt: { type: Date },
  studentFirstJoinedAt: { type: Date },

  alerts: [alertSchema],

  // What the attendance automation did to the session, for the report.
  attendance: {
    outcome: { type: String, enum: ['', 'on_time', 'late', 'missed'], default: '' },
    markedAt: { type: Date },
    studentMinutes: { type: Number },
    tutorMinutes: { type: Number },
    // Set once the job has sent the "student waiting, tutor not here" alert.
    tutorLateAlertedAt: { type: Date },
    // The tutor's own punctuality, from their first join.
    tutorOutcome: { type: String, enum: ['', 'on_time', 'late'], default: '' },
    // The student's "you missed your class" note waits for the room to close
    // (they may still walk in late); set once it has gone.
    studentToldMissedAt: { type: Date },
  },

  // Talk time, from the AI worker's voice detection (seconds).
  talk: {
    tutorSec: { type: Number, default: 0 },
    studentSec: { type: Number, default: 0 },
    overlapSec: { type: Number, default: 0 },
    longestSilenceSec: { type: Number, default: 0 },
    updatedAt: { type: Date },
  },

  transcriptLines: { type: Number, default: 0 },

  // Class chat, sent through the server so phone numbers are hidden on the way
  // (utils/phoneMask.js). The last 500 messages.
  chat: [chatSchema],

  summary: {
    status: { type: String, enum: ['', 'pending', 'ready', 'failed', 'skipped'], default: '' },
    text: { type: String, default: '' },
    points: [{ type: String }],
    followUps: [{ type: String }],
    generatedAt: { type: Date },
    error: { type: String, default: '' },
  },

  // A listener speaking to the tutor alone ("Talk to teacher"), each time.
  // A listener talking in the class: `to` 'tutor' (only the tutor heard) or
  // 'everyone' (tutor and student). Rows from before `to` existed were 'tutor'.
  whispers: [{ _id: false, userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, identity: String, to: { type: String, enum: ['tutor', 'everyone'] }, startedAt: Date, endedAt: Date }],

  // A listener pointing out a word the student read wrong (the lesson panel in
  // the class): sent to the tutor, who can add it as a mark. Counted on the QC tab.
  points: [{
    _id: false,
    id: String,
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    identity: String,
    at: Date,
    verseKey: String, // Quran word: "2:61" + position
    position: Number,
    qaidaLesson: Number, // or a Qaida cell
    qaidaPage: Number,
    line: Number,
    cell: Number,
    word: String,
  }],

  // Class audio recordings (Dec 2026), one part per time the AI worker was in
  // the room (usually one). The file is in storage under `key`; links to it are
  // signed when someone presses Play and never stored. Past `expiresAt` the file
  // is deleted and the part kept as `deleted`, so the report can say so.
  recordings: [{
    key: { type: String, required: true },
    seconds: { type: Number, default: 0 },
    bytes: { type: Number, default: 0 },
    at: { type: Date, default: Date.now },
    expiresAt: { type: Date },
    status: { type: String, enum: ['ready', 'deleted'], default: 'ready' },
    deletedAt: { type: Date },
  }],

  // Last time the AI worker sent anything — the board shows "AI on" from it.
  aiSeenAt: { type: Date },

  // What each person's browser reported about its devices and connection (Dec
  // 2026): the media server sees only "no microphone" or "left", never why. A
  // phone says here that the microphone was refused, that the page went to the
  // background, that the line dropped and it came back by itself. The last 400.
  deviceLog: [{
    _id: false,
    identity: String,
    kind: String,
    at: Date,
    event: String, // DEVICE_EVENTS in services/classroom.js
    detail: String,
    device: String, // "iPhone · Safari 18"
  }],
}, { timestamps: true })

classCallSchema.index({ status: 1, scheduledAt: -1 })
classCallSchema.index({ tutorId: 1, scheduledAt: -1 })
classCallSchema.index({ studentId: 1, scheduledAt: -1 })
classCallSchema.index({ scheduledAt: -1 })
// The recordings list and the retention job.
classCallSchema.index({ 'recordings.status': 1, 'recordings.expiresAt': 1 }, { sparse: true })

export default mongoose.model('ClassCall', classCallSchema)
