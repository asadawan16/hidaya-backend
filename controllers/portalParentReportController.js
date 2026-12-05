import ParentReport from '../models/ParentReport.js'
import Student from '../models/Student.js'
import LessonSettings from '../models/LessonSettings.js'
import { isStudentAccount } from '../middleware/studentScope.js'
import { viewerStudentScope } from '../services/studentRisk.js'
import { createNotification } from './portalNotificationController.js'
import { logActivity } from '../utils/activityLogger.js'
import { generateReports, redraft, monthLabel, pktMonths } from '../services/parentReport.js'

/**
 * Monthly parent reports (Phase 2 D1). Staff with `report.read` see the
 * reports of the students they may see (`viewerStudentScope`: everyone with
 * student.read, otherwise a tutor's own students); `report.generate` makes,
 * approves and marks them sent. A tutor edits their students' reports until
 * they are approved. Student accounts read their own approved reports only.
 * Nothing here sends anything — reports go out by hand (Q6).
 */

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const canManage = (req) => req.userPermissions?.has('report.generate')
const fail = (res, err) => {
  if (err?.status) return res.status(err.status).json({ error: err.message })
  console.error('[parent-reports]', err)
  return res.status(500).json({ error: 'Server error' })
}

/** The asked-for month; last month when none is given; null when one is given but makes no sense. */
function monthOf(q = {}) {
  const rawY = q.year ?? q.y, rawM = q.month ?? q.m
  if ((rawY == null || rawY === '') && (rawM == null || rawM === '')) return pktMonths().previous // reports are about the month that has ended
  const y = Number(rawY), m = Number(rawM)
  if (Number.isInteger(y) && y >= 2024 && y <= 2100 && Number.isInteger(m) && m >= 1 && m <= 12) return { year: y, month: m }
  return null
}
const badMonth = (res) => res.status(400).json({ error: 'Pick a real month (year 2024–2100, month 1–12)', code: 'bad_month' })

/** May this person change the report's text? Mirrors updateReport's rules, for the screen. */
const canEditReport = (req, r) => r.status !== 'sent'
  && (canManage(req) || (r.status !== 'approved' && req.userPermissions?.has('lesson.log')))

const lines = (v, n = 5) => (Array.isArray(v) ? v : String(v || '').split('\n')).map(x => String(x || '').trim()).filter(Boolean).slice(0, n).map(x => x.slice(0, 280))
function cleanBody(b = {}) {
  return { summary: String(b.summary || '').trim().slice(0, 2000), strengths: lines(b.strengths), improve: lines(b.improve), homeTips: lines(b.homeTips, 4) }
}

// The AI said "busy": the report is still queued, not failed.
const aiWaitingUntil = (r) => (r.ai?.status === 'pending' && r.ai?.retryAfter && new Date(r.ai.retryAfter) > new Date() ? r.ai.retryAfter : null)

const view = (r, req) => ({
  _id: r._id, year: r.year, month: r.month, monthLabel: monthLabel(r.year, r.month), lang: r.lang, status: r.status,
  student: r.studentId?.name ? { _id: r.studentId._id, name: r.studentId.name, rollNo: r.studentId.rollNo || '' } : { _id: r.studentId },
  tutor: r.tutorId?.name ? { _id: r.tutorId._id, name: r.tutorId.name } : null,
  data: r.data, body: r.body,
  ai: { status: r.ai?.status, error: r.ai?.error || '', hasDraft: Boolean(r.ai?.body?.summary), waitingUntil: aiWaitingUntil(r) },
  editedAt: r.editedAt, approvedAt: r.approvedAt, approvedBy: r.approvedBy?.displayName || null,
  sentVia: (r.sentVia || []).map(s => ({ channel: s.channel, at: s.at, by: s.by?.displayName || null, note: s.note })),
  updatedAt: r.updatedAt,
  ...(req ? { canEdit: canEditReport(req, r) } : {}),
})

const populate = (q) => q.populate('studentId', 'name rollNo').populate('tutorId', 'name').populate('approvedBy', 'displayName').populate('sentVia.by', 'displayName')

/** The report, if this staff member may see it (404 otherwise). */
async function reportFor(req, res) {
  if (!isId(req.params.id)) { res.status(404).json({ error: 'Report not found' }); return null }
  const r = await ParentReport.findById(req.params.id)
  const scope = r ? await viewerStudentScope(req) : null
  if (!r || (scope && !scope.some(id => String(id) === String(r.studentId)))) { res.status(404).json({ error: 'Report not found' }); return null }
  return r
}

// GET /?year&month&status&q&mine=1
export async function listReports(req, res) {
  try {
    const ym = monthOf(req.query)
    if (!ym) return badMonth(res)
    const { year, month } = ym
    const filter = { year, month }
    const scope = await viewerStudentScope(req)
    if (scope) filter.studentId = { $in: scope }
    if (req.query.mine === '1' && req.user.linkedTutorId) filter.tutorId = req.user.linkedTutorId
    const counts = Object.fromEntries((await ParentReport.aggregate([{ $match: filter }, { $group: { _id: '$status', n: { $sum: 1 } } }])).map(x => [x._id, x.n]))
    if (['draft', 'edited', 'approved', 'sent'].includes(req.query.status)) filter.status = req.query.status
    if (req.query.q?.trim()) {
      const rx = new RegExp(req.query.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      const ids = (await Student.find({ $or: [{ name: rx }, { rollNo: rx }] }).select('_id').lean()).map(s => s._id)
      filter.studentId = scope ? { $in: ids.filter(id => scope.some(s => String(s) === String(id))) } : { $in: ids }
    }
    // One row per student per month, so this is bounded by the number of students;
    // the cap is only a guard. The text isn't needed for the list.
    const rows = await populate(ParentReport.find(filter).select('-data.teachers -data.tests -ai.body -body')).sort({ updatedAt: -1 }).limit(5000).lean()
    rows.sort((a, b) => String(a.studentId?.name || '').localeCompare(String(b.studentId?.name || '')))
    const settings = canManage(req) ? (await LessonSettings.getSettings()).parentReports : undefined
    res.json({
      year, month, monthLabel: monthLabel(year, month),
      counts: { draft: counts.draft || 0, edited: counts.edited || 0, approved: counts.approved || 0, sent: counts.sent || 0 },
      pendingAi: rows.filter(r => ['pending', 'working'].includes(r.ai?.status) && !aiWaitingUntil(r)).length,
      waitingAi: rows.filter(r => aiWaitingUntil(r)).length,
      rows: rows.map(r => view(r, req)),
      settings: settings ? { autoDraft: Boolean(settings.autoDraft), lang: settings.lang || 'en' } : undefined,
    })
  } catch (err) { fail(res, err) }
}

// POST /generate { year, month, studentIds?, lang? }
export async function generate(req, res) {
  try {
    const ym = monthOf(req.body)
    if (!ym) return badMonth(res)
    const { year, month } = ym
    const { current } = pktMonths()
    if (year * 12 + month > current.year * 12 + current.month) return res.status(400).json({ error: 'That month has not started yet' })
    const studentIds = Array.isArray(req.body?.studentIds) ? req.body.studentIds.filter(isId).slice(0, 1000) : undefined
    const out = await generateReports({ year, month, studentIds, lang: req.body?.lang, userId: req.userId })
    await logActivity({ level: 'info', category: 'report', action: 'parent_reports_generated', message: `Parent reports ${monthLabel(year, month)}: ${out.created} made`, req })
    res.json(out)
  } catch (err) { fail(res, err) }
}

// GET /:id
export async function getReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// PATCH /:id { body?, lang? } — the tutor until approved; the office any time before it is sent.
export async function updateReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (r.status === 'sent') return res.status(409).json({ error: 'This report has been sent', code: 'sent' })
    if (r.status === 'approved' && !canManage(req)) return res.status(409).json({ error: 'The office has approved this report', code: 'approved' })
    if (!canManage(req) && !req.userPermissions?.has('lesson.log')) return res.status(403).json({ error: 'You can read this report but not change it' })
    if (req.body?.body) r.body = cleanBody(req.body.body)
    if (['en', 'ur'].includes(req.body?.lang)) r.lang = req.body.lang
    if (!r.body?.summary) return res.status(400).json({ error: 'Write a summary first' })
    if (r.status === 'draft') r.status = 'edited'
    r.editedBy = req.userId
    r.editedAt = new Date()
    await r.save()
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// POST /:id/redraft { lang? } — fresh numbers and words (not once approved).
export async function redraftReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (['approved', 'sent'].includes(r.status)) return res.status(409).json({ error: 'Take it back from approved first', code: r.status })
    if (!canManage(req) && !req.userPermissions?.has('lesson.log')) return res.status(403).json({ error: 'You can read this report but not change it' })
    await redraft(r, { lang: req.body?.lang })
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// POST /:id/approve — the student's own account can then read it.
export async function approveReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (['approved', 'sent'].includes(r.status)) return res.status(409).json({ error: 'Already approved', code: r.status })
    if (!r.body?.summary) return res.status(400).json({ error: 'The report is empty' })
    r.status = 'approved'
    r.approvedBy = req.userId
    r.approvedAt = new Date()
    await r.save()
    const st = await Student.findById(r.studentId).select('userId').lean()
    if (st?.userId) {
      await createNotification({
        userId: st.userId, type: 'parent_report', title: `Your report for ${monthLabel(r.year, r.month)}`,
        body: 'Your monthly progress report is ready. Open My Progress to read or download it.',
        payload: { reportId: String(r._id), link: '/portal/my-progress' },
      })
    }
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// POST /:id/unapprove — back to edited, to change it.
export async function unapproveReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (r.status !== 'approved') return res.status(409).json({ error: r.status === 'sent' ? 'This report has been sent' : 'Not approved', code: r.status })
    r.status = 'edited'
    r.approvedAt = undefined
    r.approvedBy = undefined
    await r.save()
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// POST /:id/sent { note? } — someone sent it by hand (WhatsApp from the phone).
export async function markSent(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (!['approved', 'sent'].includes(r.status)) return res.status(409).json({ error: 'Approve it before sending', code: r.status })
    r.sentVia.push({ channel: 'whatsapp_phone', by: req.userId, at: new Date(), note: String(req.body?.note || '').slice(0, 200) })
    r.status = 'sent'
    await r.save()
    await logActivity({ level: 'info', category: 'report', action: 'parent_report_sent', message: `Parent report ${r._id} sent by hand`, req })
    res.json(view(await populate(ParentReport.findById(r._id)).lean(), req))
  } catch (err) { fail(res, err) }
}

// DELETE /:id — not once sent.
export async function deleteReport(req, res) {
  try {
    const r = await reportFor(req, res); if (!r) return
    if (r.status === 'sent') return res.status(409).json({ error: 'A sent report is kept', code: 'sent' })
    await r.deleteOne()
    res.json({ ok: true })
  } catch (err) { fail(res, err) }
}

// PUT /settings { autoDraft?, lang? }
export async function saveSettings(req, res) {
  try {
    const set = {}
    if (typeof req.body?.autoDraft === 'boolean') set['parentReports.autoDraft'] = req.body.autoDraft
    if (['en', 'ur'].includes(req.body?.lang)) set['parentReports.lang'] = req.body.lang
    await LessonSettings.getSettings()
    await LessonSettings.updateOne({ key: 'default' }, { $set: set })
    const s = (await LessonSettings.getSettings()).parentReports
    res.json({ autoDraft: Boolean(s.autoDraft), lang: s.lang || 'en' })
  } catch (err) { fail(res, err) }
}

// GET /mine — a student account's own approved reports (newest first).
export async function myReports(req, res) {
  try {
    if (!isStudentAccount(req) || !req.user.linkedStudentId) return res.json({ reports: [] })
    const rows = await populate(ParentReport.find({ studentId: req.user.linkedStudentId, status: { $in: ['approved', 'sent'] } }))
      .sort({ year: -1, month: -1 }).limit(24).lean()
    // Only what the family's view and its PDF need — no AI notes, staff ids or edit history.
    res.json({
      reports: rows.map(r => ({
        _id: r._id, year: r.year, month: r.month, monthLabel: monthLabel(r.year, r.month), lang: r.lang, status: r.status,
        student: r.studentId?.name ? { name: r.studentId.name, rollNo: r.studentId.rollNo || '' } : null,
        tutor: r.tutorId?.name ? { name: r.tutorId.name } : null,
        data: { ...(r.data || {}), teachers: (r.data?.teachers || []).map(t => ({ name: t.name })) },
        body: r.body, approvedAt: r.approvedAt,
      })),
    })
  } catch (err) { fail(res, err) }
}
