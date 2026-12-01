import crypto from 'node:crypto'
import TutorApplication, { HIRING_STAGES } from '../models/TutorApplication.js'
import TutorProfile from '../models/TutorProfile.js'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Notification from '../models/Notification.js'
import CoachSession from '../models/CoachSession.js'
import { createNotification } from './portalNotificationController.js'
import { generateTutorId } from './portalTutorController.js'
import { logActivity } from '../utils/activityLogger.js'

/**
 * Tutor hiring pipeline (Phase 2, D6). People apply on the public careers
 * form (or are added by hand); the Hiring board moves them through
 * applied → review → interview → training → test → documents → hired, or
 * rejected. A card is "stuck" when it has sat in its stage longer than
 * STUCK_DAYS — worked out when read, and a daily note tells the people who
 * manage hiring. For the test stage a candidate can get a portal account
 * that only opens the English Coach; hiring turns that account (or a new
 * one) into a tutor.
 */

export const STUCK_DAYS = { applied: 2, review: 3, interview: 5, training: 14, test: 5, documents: 7 }
const OPEN = ['applied', 'review', 'interview', 'training', 'test', 'documents']
const SUBJECTS = ['qaida', 'nazra', 'hifz', 'tajweed', 'islamic_studies', 'arabic', 'english']
const DAY = 86400_000
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max)
const fail = (res, err, what) => { console.error(`${what} error:`, err); res.status(500).json({ error: 'Server error' }) }
const tempPassword = () => `Hid@${crypto.randomBytes(4).toString('hex')}`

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

/** Active users whose roles hold this permission. */
async function holdersOf(permission) {
  const roles = await Role.find({ permissions: permission }).select('_id').lean()
  if (!roles.length) return []
  return User.find({ status: 'active', roles: { $in: roles.map(r => r._id) } }).select('_id').lean()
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
    if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) return res.status(400).json({ error: 'That email does not look right' })
    // Applied again in the last 30 days and still open → one card, not two.
    const since = new Date(Date.now() - 30 * DAY)
    const or = [fields.email && { email: fields.email }, fields.phone && { phone: fields.phone }].filter(Boolean)
    const existing = await TutorApplication.findOne({ $or: or, stage: { $in: OPEN }, createdAt: { $gte: since } })
    if (existing) {
      existing.set({ ...fields, notes: [existing.notes, `Applied again ${new Date().toISOString().slice(0, 10)}`].filter(Boolean).join('\n') })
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
      ? await CoachSession.find({ userId: a.candidateUserId }).sort({ createdAt: -1 }).limit(10).select('status result.overall result.band result.cefr scenario.title createdAt').lean()
      : []
    const candidate = a.candidateUserId ? await User.findById(a.candidateUserId).select('email status').lean() : null
    res.json({
      ...view(a),
      stageHistory: (a.stageHistory || []).map(h => ({ stage: h.stage, at: h.at, note: h.note, by: h.by?.displayName || h.by?.email || '' })),
      candidate: candidate ? { email: candidate.email, status: candidate.status } : null,
      coach: coach.map(c => ({ _id: c._id, status: c.status, overall: c.result?.overall ?? null, band: c.result?.band || '', cefr: c.result?.cefr || '', scenario: c.scenario?.title || '', at: c.createdAt })),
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
    a.set(cleanFields(b))
    if (b.owner !== undefined) a.owner = isId(b.owner) ? b.owner : undefined
    if (b.interview) {
      if (b.interview.at !== undefined) a.interview.at = b.interview.at ? new Date(b.interview.at) : undefined
      if (b.interview.notes !== undefined) a.interview.notes = str(b.interview.notes, 4000)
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
    if (a.stage !== stage) {
      a.stage = stage
      a.stageEnteredAt = new Date()
      a.stageHistory.push({ stage, by: req.user._id, note: str(req.body.note, 500) })
    }
    if (stage === 'rejected') a.rejectedReason = str(req.body.rejectedReason, 500)
    await a.save()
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
    const score = Number(b.score)
    if (!Number.isFinite(score) || score < 0 || score > 100) return res.status(400).json({ error: 'Score is 0–100' })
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

// POST /portal/hiring/:id/candidate-account — a login for the English Coach test.
// The password is shown once.
export async function createCandidateAccount(req, res) {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Not found' })
    const a = await TutorApplication.findById(req.params.id)
    if (!a) return res.status(404).json({ error: 'Not found' })
    if (a.candidateUserId) return res.status(409).json({ error: 'This candidate already has a test login' })
    if (!a.email) return res.status(400).json({ error: 'Add the candidate’s email first' })
    if (await User.exists({ email: a.email })) return res.status(409).json({ error: 'A portal account already uses this email' })
    const role = await candidateRole()
    const password = tempPassword()
    const user = await User.create({ email: a.email, password, displayName: a.name, phone: a.phone, roles: [role._id], status: 'active' })
    a.candidateUserId = user._id
    if (a.stage !== 'test' && OPEN.includes(a.stage)) { a.stage = 'test'; a.stageEnteredAt = new Date(); a.stageHistory.push({ stage: 'test', by: req.user._id, note: 'English test login made' }) }
    await a.save()
    await logActivity({ level: 'info', category: 'hiring', action: 'candidate_account', message: `English test login for ${a.name}`, req, meta: { applicationId: a._id, userId: user._id } }).catch(() => {})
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
    if (!a.email) return res.status(400).json({ error: 'Add the candidate’s email first — it becomes their login' })
    const tutorRole = await Role.findOne({ key: 'tutor' })
    if (!tutorRole) return res.status(400).json({ error: 'Tutor role not found' })
    const wanted = str(req.body?.tutorId, 20).toUpperCase()
    if (wanted && (!/^[A-Z0-9-]{2,20}$/.test(wanted) || await TutorProfile.exists({ tutorId: wanted }))) {
      return res.status(400).json({ error: 'That tutor ID is not valid or already used' })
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
    a.stageHistory.push({ stage: 'hired', by: req.user._id })
    a.hiredTutorId = tutor._id
    await a.save()
    await logActivity({ level: 'info', category: 'hiring', action: 'tutor_hired', message: `Hired ${a.name} as ${tutor.tutorId}`, req, meta: { applicationId: a._id, tutorId: tutor._id } }).catch(() => {})
    res.status(201).json({ tutor: { _id: tutor._id, tutorId: tutor.tutorId, name: tutor.name }, email: a.email, password, keptTestLogin: !password, application: view(a.toObject()) })
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'That email or tutor ID is already in use' })
    fail(res, err, 'Hire')
  }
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

