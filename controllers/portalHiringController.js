import crypto from 'node:crypto'
import TutorApplication, { HIRING_STAGES } from '../models/TutorApplication.js'
import TutorProfile from '../models/TutorProfile.js'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Notification from '../models/Notification.js'
import CoachSession from '../models/CoachSession.js'
import CoachSettings from '../models/CoachSettings.js'
import { createNotification } from './portalNotificationController.js'
import { DIFFICULTIES, ALLOWED_DURATIONS } from '../config/coachScenarios.js'
import { allScenarios } from '../services/coachScripts.js'
import { cleanTestSpec, MAX_LEVELS } from '../services/coachProgress.js'
import {
  holdersOf, passesTraining, trainingRule, trainingStatus, trainingOf, ensureTrainingTest, syncTrainingTests,
} from '../services/hiringTraining.js'
import { pickable, levelsView } from './portalCoachLevelController.js'
import { generateTutorId } from './portalTutorController.js'
import { logActivity } from '../utils/activityLogger.js'

/**
 * Tutor hiring pipeline (Phase 2, D6). People apply on the public careers
 * form (or are added by hand); the Hiring board moves them through
 * applied → review → interview → training → test → documents → hired, or
 * rejected. A card is "stuck" when it has sat in its stage longer than
 * STUCK_DAYS — worked out when read, and a daily note tells the people who
 * manage hiring. A candidate gets a portal account that only opens the
 * English Coach; making it moves the card to Training, where the English
 * training (services/hiringTraining.js: levels + a test, set on the Hiring
 * page) must be finished before the card moves on (or "move anyway").
 * Hiring turns that account (or a new one) into a tutor.
 */

export const STUCK_DAYS = { applied: 2, review: 3, interview: 5, training: 14, test: 5, documents: 7 }
const OPEN = ['applied', 'review', 'interview', 'training', 'test', 'documents']
const SUBJECTS = ['qaida', 'nazra', 'hifz', 'tajweed', 'islamic_studies', 'arabic', 'english']
const DAY = 86400_000
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max)
const fail = (res, err, what) => { console.error(`${what} error:`, err); res.status(500).json({ error: 'Server error' }) }
const tempPassword = () => `Hid@${crypto.randomBytes(4).toString('hex')}`
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const today = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10) // PKT
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)

/**
 * A phone number matched on its last 10 digits, whatever the formatting:
 * 0300-1234567, 03001234567 and +92 300 1234567 are the same number.
 * Null when there are fewer than 7 digits to go on.
 */
export function phoneMatcher(phone) {
  const d = last10(phone)
  if (d.length < 7) return null
  return new RegExp(`${d.split('').join('\\D*')}\\D*$`)
}

export function stuckInfo(app, now = Date.now()) {
  const days = Math.floor((now - new Date(app.stageEnteredAt || app.createdAt).getTime()) / DAY)
  const limit = STUCK_DAYS[app.stage]
  return { daysInStage: days, stuck: Boolean(limit != null && days > limit), stuckAfter: limit ?? null }
}

const view = (a) => ({
  ...a,
  ...stuckInfo(a),
  // Populated on the board and the card; a bare id after an update.
  owner: a.owner?.email ? { _id: a.owner._id, name: a.owner.displayName || a.owner.email } : a.owner ? String(a.owner) : null,
})

function cleanFields(b = {}) {
  const out = {}
  for (const k of ['name', 'phone', 'city', 'country', 'availability', 'qualifications']) if (b[k] !== undefined) out[k] = str(b[k], k === 'qualifications' ? 1000 : 200)
  if (b.email !== undefined) out.email = str(b.email, 160).toLowerCase()
  if (b.about !== undefined) out.about = str(b.about, 2000)
  if (b.notes !== undefined) out.notes = str(b.notes, 4000)
  if (b.cvUrl !== undefined) { const u = str(b.cvUrl, 500); out.cvUrl = /^https?:\/\//i.test(u) ? u : '' }
  if (['', 'male', 'female'].includes(b.gender)) out.gender = b.gender
  if (b.experienceYears !== undefined && b.experienceYears !== '') { const n = Number(b.experienceYears); if (Number.isFinite(n)) out.experienceYears = Math.max(0, Math.min(60, Math.round(n))) }
  if (Array.isArray(b.subjects)) out.subjects = [...new Set(b.subjects.filter(s => SUBJECTS.includes(s)))]
  return out
}

// ── Public: the careers form ──────────────────────────────────────────────

// POST /api/public/careers — no login; rate-limited in index.js. A bot that
// fills the hidden `website` field gets a quiet 201 and nothing is saved.
export async function submitApplication(req, res) {
  try {
    const b = req.body || {}
    if (b.website) return res.status(201).json({ ok: true })
    const fields = cleanFields(b)
    if (!fields.name || fields.name.length < 2) return res.status(400).json({ error: 'Please write your name' })
    if (!fields.phone && !fields.email) return res.status(400).json({ error: 'Please give a phone number or an email' })
    if (fields.email && !EMAIL.test(fields.email)) return res.status(400).json({ error: 'That email does not look right' })
    // Applied again in the last 30 days and still open → one card, not two.
    const since = new Date(Date.now() - 30 * DAY)
    const phoneRx = phoneMatcher(fields.phone)
    const or = [fields.email && { email: fields.email }, phoneRx && { phone: phoneRx }].filter(Boolean)
    const existing = or.length ? await TutorApplication.findOne({ $or: or, stage: { $in: OPEN }, createdAt: { $gte: since } }) : null
    if (existing) {
      // Anyone can type someone else's email or number, so a repeat never
      // overwrites the card: it only fills what is still empty, and anything
      // different is written into the notes as text for a person to check.
      mergeRepeat(existing, fields)
      await existing.save()
      return res.status(201).json({ ok: true })
    }
    const app = await TutorApplication.create({ ...fields, source: 'careers', stage: 'applied', stageEnteredAt: new Date(), stageHistory: [{ stage: 'applied' }] })
    for (const u of await holdersOf('hiring.manage')) {
      await createNotification({ userId: u._id, type: 'hiring_new', title: 'New tutor application', body: `${app.name}${app.city ? ` from ${app.city}` : ''} applied to teach.`, payload: { applicationId: String(app._id) } })
    }
    res.status(201).json({ ok: true })
  } catch (err) { fail(res, err, 'Careers application') }
}

const REPEAT_LABEL = {
  name: 'name', email: 'email', phone: 'phone', city: 'city', country: 'country', gender: 'gender',
  qualifications: 'qualifications', availability: 'can teach', about: 'about', cvUrl: 'CV link',
  experienceYears: 'years teaching', subjects: 'subjects',
}
const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length)
const asText = (v) => (Array.isArray(v) ? v.join(', ') : String(v)).replace(/\s+/g, ' ').slice(0, 200)

/** A repeat application: fill only the empty fields; list anything different as text in the notes. */
export function mergeRepeat(card, fields) {
  const changed = []
  for (const [k, v] of Object.entries(fields)) {
    if (!(k in REPEAT_LABEL) || isEmpty(v)) continue
    const cur = card[k]
    if (isEmpty(cur)) { card[k] = v; continue }
    const same = k === 'phone' ? last10(cur) === last10(v)
      : k === 'subjects' ? [...cur].sort().join() === [...v].sort().join()
        : String(cur).trim().toLowerCase() === String(v).trim().toLowerCase()
    if (!same) changed.push(`${REPEAT_LABEL[k]} "${asText(v)}"`)
  }
  const line = `Applied again on ${today()}${changed.length ? ` with different details: ${changed.join('; ')}` : ''}.`
  card.notes = [card.notes, line.slice(0, 1500)].filter(Boolean).join('\n')
}

// ── The board ─────────────────────────────────────────────────────────────

// GET /portal/hiring?stage=&q=&closed=1 — open cards by default; counts per stage.
export async function listApplications(req, res) {
  try {
    const q = {}
    if (req.query.stage && HIRING_STAGES.includes(req.query.stage)) q.stage = req.query.stage
    else if (req.query.closed !== '1') q.stage = { $in: OPEN }
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      q.$or = [{ name: rx }, { email: rx }, { phone: rx }, { city: rx }]
    }
    const [records, counts] = await Promise.all([
      TutorApplication.find(q).sort({ stageEnteredAt: 1 }).limit(500).populate('owner', 'displayName email').select('-stageHistory -documents.key').lean(),
      TutorApplication.aggregate([{ $group: { _id: '$stage', n: { $sum: 1 } } }]),
    ])
    const list = records.map(view)
    // The Training column's cards carry a short "how far along" line
    const inTraining = list.filter(a => a.stage === 'training')
    if (inTraining.length) {
      const status = await trainingStatus(inTraining)
      for (const a of inTraining) {
        const t = status.get(String(a._id))
        a.training = { complete: t.complete, label: t.label }
      }
    }
    res.json({
      records: list,
      counts: Object.fromEntries(HIRING_STAGES.map(s => [s, counts.find(c => c._id === s)?.n || 0])),
      stuck: list.filter(a => a.stuck).length,
      stuckDays: STUCK_DAYS,
    })
  } catch (err) { fail(res, err, 'Hiring list') }
}

// GET /portal/hiring/:id — the card, its history and the candidate's English Coach results.
export async function getApplication(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
      .populate('owner', 'displayName email').populate('stageHistory.by', 'displayName email')
      .populate('hiredTutorId', 'name tutorId').lean()
    if (!a) return res.status(404).json({ error: 'Not found' })
    const coach = a.candidateUserId
      ? await CoachSession.find({ userId: a.candidateUserId }).sort({ createdAt: -1 }).limit(10).select('status result.overall result.band result.cefr scenario.title levelNumber createdAt').lean()
      : []
    const candidate = a.candidateUserId ? await User.findById(a.candidateUserId).select('email status').lean() : null
    const settings = await CoachSettings.getSettings()
    const training = await trainingOf(a, settings)
    const rule = trainingRule(settings)
    res.json({
      ...view(a),
      stageHistory: (a.stageHistory || []).map(h => ({ stage: h.stage, at: h.at, note: h.note, by: h.by?.displayName || h.by?.email || '' })),
      candidate: candidate ? { email: candidate.email, status: candidate.status } : null,
      coach: coach.map(c => ({ _id: c._id, status: c.status, overall: c.result?.overall ?? null, band: c.result?.band || '', cefr: c.result?.cefr || '', scenario: c.scenario?.title || '', levelNumber: c.levelNumber || null, at: c.createdAt })),
      training: { ...training, rule: { levelsRequired: rule.levelsRequired, test: rule.test } },
    })
  } catch (err) { fail(res, err, 'Hiring application') }
}

// POST /portal/hiring — add someone by hand (a referral, a walk-in).
export async function createApplication(req, res) {
  try {
    const fields = cleanFields(req.body)
    if (!fields.name || fields.name.length < 2) return res.status(400).json({ error: 'Name is required' })
    const app = await TutorApplication.create({ ...fields, source: 'manual', owner: req.user._id, stageHistory: [{ stage: 'applied', by: req.user._id }] })
    res.status(201).json(view(app.toObject()))
  } catch (err) { fail(res, err, 'Create application') }
}

// PATCH /portal/hiring/:id — details, notes, owner, interview.
export async function updateApplication(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    const b = req.body || {}
    const fields = cleanFields(b)
    if (fields.name !== undefined && fields.name.length < 2) return res.status(400).json({ error: 'The name can’t be empty' })
    if (fields.email && !EMAIL.test(fields.email)) return res.status(400).json({ error: 'That email does not look right' })
    const clearYears = b.experienceYears === '' || b.experienceYears === null
    if (b.experienceYears !== undefined && !clearYears && fields.experienceYears === undefined) return res.status(400).json({ error: 'Years of teaching must be a number' })
    const iv = b.interview && typeof b.interview === 'object' ? b.interview : null
    const interviewAt = iv?.at ? new Date(iv.at) : null
    if (interviewAt && Number.isNaN(interviewAt.getTime())) return res.status(400).json({ error: 'That interview date does not look right' })
    a.set(fields)
    if (clearYears) a.experienceYears = undefined
    if (b.owner !== undefined) a.owner = isId(b.owner) ? b.owner : undefined
    if (iv) {
      if (iv.at !== undefined) a.interview.at = interviewAt || undefined
      if (iv.notes !== undefined) a.interview.notes = str(iv.notes, 4000)
      a.interview.by = req.user._id
    }
    await a.save()
    res.json(view(a.toObject()))
  } catch (err) { fail(res, err, 'Update application') }
}

// POST /portal/hiring/:id/stage { stage, note, rejectedReason } — any open stage or rejected; Hire has its own button.
export async function moveStage(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const { stage } = req.body || {}
    if (![...OPEN, 'rejected'].includes(stage)) return res.status(400).json({ error: 'Choose a stage (use Hire to hire)' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    if (a.stage === 'hired') return res.status(409).json({ error: 'Already hired' })
    const reopening = a.stage === 'rejected' && stage !== 'rejected'
    // Past Training only once the English training is finished (or forced)
    let early = ''
    if (passesTraining(a.stage, stage)) {
      const t = await trainingOf(a)
      if (!t.complete) {
        if (req.body.force !== true) return res.status(409).json({ code: 'training_incomplete', error: 'Their English training is not finished yet.', missing: t.missing })
        early = 'Moved on before training was finished'
      }
    }
    if (a.stage !== stage) {
      a.stage = stage
      a.stageEnteredAt = new Date()
      const note = str(req.body.note, 500) || (reopening ? 'Reopened' : '')
      a.stageHistory.push({ stage, by: req.user._id, note: [note, early].filter(Boolean).join('. ') })
    }
    if (stage === 'rejected') a.rejectedReason = str(req.body.rejectedReason, 500)
    if (reopening) a.rejectedReason = ''
    await a.save()
    // A rejected candidate's English test login is switched off (it spends the
    // coach's AI quota); reopening the card switches it back on.
    if (stage === 'rejected') await setCandidateLogin(a, false)
    if (reopening) await setCandidateLogin(a, true)
    // In Training with a login: the training test is given to them
    if (stage === 'training') await ensureTrainingTest(a, { by: req.user })
    res.json(view(a.toObject()))
  } catch (err) { fail(res, err, 'Move application') }
}

// POST /portal/hiring/:id/tests { kind, score, note } — a recitation / teaching / English mark.
export async function addTestResult(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    const b = req.body || {}
    // Number('') is 0, so a blank mark must be refused before it is read.
    const score = b.score === '' || b.score == null || typeof b.score === 'boolean' ? NaN : Number(b.score)
    if (!Number.isFinite(score) || score < 0 || score > 100) return res.status(400).json({ error: 'Write a mark from 0 to 100' })
    a.testResults.push({ kind: ['recitation', 'teaching', 'english', 'other'].includes(b.kind) ? b.kind : 'other', score: Math.round(score), note: str(b.note, 500), by: req.user._id })
    await a.save()
    res.json(view(a.toObject()))
  } catch (err) { fail(res, err, 'Hiring test') }
}

// ── Documents (S3) ────────────────────────────────────────────────────────

async function s3() { return import('../config/s3.js') }

// POST /portal/hiring/:id/documents/presign { fileName, contentType } → { uploadUrl, key }
export async function presignDocument(req, res) {
  try {
    if (!isId(req.params.id) || !(await TutorApplication.exists({ _id: req.params.id }))) return res.status(404).json({ error: 'Not found' })
    const fileName = str(req.body?.fileName, 120)
    const contentType = str(req.body?.contentType, 100)
    if (!fileName) return res.status(400).json({ error: 'fileName is required' })
    if (!/^(application\/pdf|image\/(png|jpeg|webp)|application\/(msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document))$/.test(contentType)) {
      return res.status(400).json({ error: 'PDF, Word or a photo only' })
    }
    const { buildKey, presignPut } = await s3()
    const key = buildKey(fileName, `hiring/${req.params.id}`)
    res.json({ uploadUrl: await presignPut({ key, contentType }), key })
  } catch (err) { fail(res, err, 'Hiring presign') }
}

// POST /portal/hiring/:id/documents { name, key } — after the browser uploaded it.
export async function attachDocument(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    const key = str(req.body?.key, 300)
    if (!key.startsWith(`hiring/${a._id}/`)) return res.status(400).json({ error: 'Upload the file first' })
    a.documents.push({ name: str(req.body?.name, 120) || key.split('/').pop(), key, by: req.user._id })
    await a.save()
    res.json(view(a.toObject()))
  } catch (err) { fail(res, err, 'Hiring document') }
}

// GET /portal/hiring/:id/documents/:docId — a short-lived link to read it.
export async function documentUrl(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id).lean()
    const d = a?.documents?.find(x => String(x._id) === String(req.params.docId))
    if (!d) return res.status(404).json({ error: 'Not found' })
    const { presignGet } = await s3()
    res.json({ url: await presignGet(d.key) })
  } catch (err) { fail(res, err, 'Hiring document link') }
}

// DELETE /portal/hiring/:id/documents/:docId
export async function removeDocument(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    a.documents = a.documents.filter(d => String(d._id) !== String(req.params.docId))
    await a.save()
    res.json(view(a.toObject()))
  } catch (err) { fail(res, err, 'Hiring document remove') }
}

// ── Accounts: the English test, then hiring ───────────────────────────────

/** The `candidate` role: the English Coach and nothing else. Made on first use. */
export async function candidateRole() {
  let role = await Role.findOne({ key: 'candidate' })
  if (!role) role = await Role.create({ key: 'candidate', name: 'Candidate (English test only)', permissions: ['coach.practice'], system: true })
  return role
}

/**
 * Switch a candidate's test login off (rejected) or back on (reopened) — only
 * while it is still a candidate-only account, never once it became a tutor's.
 */
async function setCandidateLogin(app, on) {
  if (!app.candidateUserId) return
  const role = await Role.findOne({ key: 'candidate' }).select('_id').lean()
  if (!role) return
  await User.updateOne(
    { _id: app.candidateUserId, roles: { $size: 1, $all: [role._id] }, status: on ? 'suspended' : 'active' },
    { $set: { status: on ? 'active' : 'suspended' } },
  )
}

// POST /portal/hiring/:id/candidate-account — a login for the English Coach
// training; the card moves to Training. The password is shown once.
export async function createCandidateAccount(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    if (a.candidateUserId) return res.status(409).json({ error: 'This candidate already has a test login' })
    if (a.stage === 'rejected') return res.status(409).json({ error: 'Reopen this applicant first' })
    if (!a.email) return res.status(400).json({ error: 'Add the candidate’s email first' })
    if (await User.exists({ email: a.email })) return res.status(409).json({ error: 'A portal account already uses this email' })
    const role = await candidateRole()
    const password = tempPassword()
    const user = await User.create({ email: a.email, password, displayName: a.name, phone: a.phone, roles: [role._id], status: 'active' })
    a.candidateUserId = user._id
    // From an earlier stage the card moves to Training; from Training on it stays
    if (OPEN.indexOf(a.stage) < OPEN.indexOf('training')) {
      a.stage = 'training'
      a.stageEnteredAt = new Date()
      a.stageHistory.push({ stage: 'training', by: req.user._id, note: 'English training login made' })
    }
    await a.save()
    await ensureTrainingTest(a, { by: req.user })
    await logActivity({ level: 'info', category: 'hiring', action: 'candidate_account', message: `English training login for ${a.name}`, req, meta: { applicationId: a._id, userId: user._id } }).catch(() => {})
    res.status(201).json({ email: a.email, password, application: view(a.toObject()) })
  } catch (err) { fail(res, err, 'Candidate account') }
}

// POST /portal/hiring/:id/hire { tutorId? } — a tutor profile + a tutor login
// (the candidate's test login becomes it, or a new one). The password is shown once.
export async function hire(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    if (a.stage === 'hired') return res.status(409).json({ error: 'Already hired' })
    if (a.stage === 'rejected') return res.status(409).json({ error: 'This applicant was rejected — reopen the card before hiring' })
    if (!a.email) return res.status(400).json({ error: 'Add the candidate’s email first — it becomes their login' })
    const tutorRole = await Role.findOne({ key: 'tutor' })
    if (!tutorRole) return res.status(400).json({ error: 'Tutor role not found' })
    const wanted = str(req.body?.tutorId, 20).toUpperCase()
    if (wanted && (!/^[A-Z0-9-]{2,20}$/.test(wanted) || await TutorProfile.exists({ tutorId: wanted }))) {
      return res.status(400).json({ error: 'That tutor ID is not valid or already used' })
    }

    let early = false
    if (passesTraining(a.stage, 'hired')) {
      const t = await trainingOf(a)
      if (!t.complete) {
        if (req.body?.force !== true) return res.status(409).json({ code: 'training_incomplete', error: 'Their English training is not finished yet.', missing: t.missing })
        early = true
      }
    }

    let user = a.candidateUserId ? await User.findById(a.candidateUserId) : null
    let password = null
    if (!user) {
      if (await User.exists({ email: a.email })) return res.status(409).json({ error: 'A portal account already uses this email' })
      password = tempPassword()
      user = await User.create({ email: a.email, password, displayName: a.name, phone: a.phone, roles: [tutorRole._id], status: 'active', mustLoginWithinShift: true })
    } else {
      user.roles = [tutorRole._id]
      user.mustLoginWithinShift = true
      user.status = 'active'
    }
    const tutor = await TutorProfile.create({
      tutorId: wanted || await generateTutorId(),
      userId: user._id, name: a.name, phone: a.phone, email: a.email,
      notes: [a.qualifications && `Qualifications: ${a.qualifications}`, a.experienceYears != null && `Experience: ${a.experienceYears} years`].filter(Boolean).join('\n'),
    })
    user.linkedTutorId = tutor._id
    await user.save()
    a.stage = 'hired'
    a.stageEnteredAt = new Date()
    a.stageHistory.push({ stage: 'hired', by: req.user._id, ...(early && { note: 'Hired before training was finished' }) })
    a.hiredTutorId = tutor._id
    await a.save()
    await logActivity({ level: 'info', category: 'hiring', action: 'tutor_hired', message: `Hired ${a.name} as ${tutor.tutorId}`, req, meta: { applicationId: a._id, tutorId: tutor._id } }).catch(() => {})
    res.status(201).json({ tutor: { _id: tutor._id, tutorId: tutor.tutorId, name: tutor.name }, email: a.email, password, keptTestLogin: !password, application: view(a.toObject()) })
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'That email or tutor ID is already in use' })
    fail(res, err, 'Hire')
  }
}

// ── What the Training stage asks for ──────────────────────────────────────

async function trainingSettingsView(settings) {
  const scenarios = await allScenarios(settings.scriptMode)
  const ht = settings.hiringTraining || {}
  const rule = trainingRule(settings)
  return {
    levelsRequired: Number.isInteger(ht.levelsRequired) ? ht.levelsRequired : 1,
    levelsInUse: rule.levelsRequired,
    levelsDefined: rule.levelsDefined,
    test: rule.test,
    // For the test picker (the same shape the English Coach's test forms use)
    catalog: {
      scenarios: pickable(scenarios),
      difficulties: Object.fromEntries(Object.entries(DIFFICULTIES).map(([k, v]) => [k, { label: v.label }])),
      durations: ALLOWED_DURATIONS,
      levels: levelsView(settings.levels, scenarios),
    },
  }
}

// GET /portal/hiring/training-settings
export async function getTrainingSettings(req, res) {
  try {
    res.json(await trainingSettingsView(await CoachSettings.getSettings()))
  } catch (err) { fail(res, err, 'Training settings') }
}

// PUT /portal/hiring/training-settings { levelsRequired, test: null | { scenarioKey, difficulty, durationMin?, passScore? } }
export async function saveTrainingSettings(req, res) {
  try {
    const b = req.body || {}
    const settings = await CoachSettings.getSettings()
    const n = Number(b.levelsRequired)
    if (!Number.isInteger(n) || n < 0 || n > MAX_LEVELS) return res.status(400).json({ error: 'Choose how many English levels to finish (0 for none).' })
    if (n > settings.levels.length) {
      return res.status(400).json({ error: settings.levels.length ? `The English Coach has ${settings.levels.length} level${settings.levels.length === 1 ? '' : 's'}. Choose ${settings.levels.length} or fewer.` : 'The English Coach has no levels yet. Add them on its Levels tab first, or choose 0.' })
    }
    let test
    if (b.test && typeof b.test === 'object') {
      const { spec, error } = cleanTestSpec(b.test, await allScenarios(settings.scriptMode), { defaultPass: 60 })
      if (error) return res.status(400).json({ error })
      test = { scenarioKey: spec.scenarioKey, scenarioTitle: spec.scenarioTitle, difficulty: spec.difficulty, passScore: spec.passScore, ...(spec.durationMin && { durationMin: spec.durationMin }) }
    }
    settings.hiringTraining = { levelsRequired: n, test }
    settings.markModified('hiringTraining')
    settings.updatedBy = req.user._id
    await settings.save()
    // Candidates already in Training get the new test (or lose the old one)
    const synced = await syncTrainingTests(settings, req.user)
    await logActivity({ level: 'info', category: 'hiring', action: 'training_settings', message: `Hiring training: ${n} level${n === 1 ? '' : 's'}${test ? ` + "${test.scenarioTitle}"` : ''}`, req, meta: { levelsRequired: n, test: test?.scenarioKey || null, synced } }).catch(() => {})
    res.json(await trainingSettingsView(settings))
  } catch (err) { fail(res, err, 'Save training settings') }
}

// ── The daily "stuck" note ─────────────────────────────────────────────────

/**
 * Once a day (after 9 AM PKT), tell everyone who manages hiring how many
 * cards are stuck. Skipped when nothing is, and never twice a day per person
 * (checked against today's notifications, so a restart doesn't resend).
 */
export async function runHiringReminders({ now = new Date() } = {}) {
  try {
    const pkt = new Date(now.getTime() + 5 * 3600_000)
    if (pkt.getUTCHours() < 9) return 0
    const open = await TutorApplication.find({ stage: { $in: OPEN } }).select('stage stageEnteredAt createdAt name').lean()
    const stuck = open.filter(a => stuckInfo(a, now.getTime()).stuck)
    if (!stuck.length) return 0
    const dayStart = new Date(Date.parse(`${pkt.toISOString().slice(0, 10)}T00:00:00+05:00`))
    let sent = 0
    for (const u of await holdersOf('hiring.manage')) {
      if (await Notification.exists({ userId: u._id, type: 'hiring_stuck', createdAt: { $gte: dayStart } })) continue
      await createNotification({
        userId: u._id, type: 'hiring_stuck',
        title: `${stuck.length} applicant${stuck.length === 1 ? '' : 's'} waiting too long`,
        body: stuck.slice(0, 3).map(a => `${a.name} (${a.stage})`).join(', ') + (stuck.length > 3 ? ` and ${stuck.length - 3} more` : ''),
        payload: { count: stuck.length },
      })
      sent++
    }
    return sent
  } catch (err) {
    console.error('[hiring] reminders', err.message)
    return 0
  }
}

