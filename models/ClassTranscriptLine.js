import mongoose from 'mongoose'

// One line of a class's transcript — what one speaker said in one stretch of
// speech, as heard by the classroom AI worker (Whisper). Audio is never stored;
// this text is all that remains of it.
const classTranscriptLineSchema = new mongoose.Schema({
  callId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassCall', required: true },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassSession', required: true },
  identity: { type: String, required: true },
  kind: { type: String, enum: ['tutor', 'student', 'observer', 'other'], required: true },
  name: { type: String, default: '' },
  text: { type: String, required: true, trim: true },
  at: { type: Date, required: true }, // when the stretch of speech began
  durationMs: { type: Number, default: 0 },
  lang: { type: String, default: '' },
  // The worker's own id for the chunk, so a re-sent batch is a no-op.
  chunkId: { type: String, required: true },
}, { timestamps: true })

classTranscriptLineSchema.index({ callId: 1, at: 1 })
classTranscriptLineSchema.index({ callId: 1, chunkId: 1 }, { unique: true })

export default mongoose.model('ClassTranscriptLine', classTranscriptLineSchema)
