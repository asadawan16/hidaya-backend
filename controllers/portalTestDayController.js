import TestDayPlan from '../models/TestDayPlan.js'
import { logActivity } from '../utils/activityLogger.js'
import {
  TestDayError, testDateFor, testDayHolidays, shuffle, optionsFor, setTester, publish, unpublish, planView, mine, testDue,
} from '../services/testDay.js'

/**
 * Monthly test day (Phase 2 D3) — Assessments → Test day. Seeing the plan
 * and the test-due list needs `student.read` (oversight roles; tutors only
 * pick students); shuffling, editing and publishing need `schedule.manage`.
 * A tutor's own list is `GET /mine`. Rules live in services/testDay.js.
 */

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const DAY = /^\d{4}-\d{2}-\d{2}$/

function fail(res, err) {
  if (err instanceof TestDayError) return res.status(err.status).json({ error: err.message, code: err.code })
  console.error('[test-day]', err)
  return res.status(500).json({ error: 'Server error' })
}

function monthOf(q) {
  const y = Number(q.year), m = Number(q.month)
  if (Number.isInteger(y) && y >= 2024 && y <= 2100 && Number.isInteger(m) && m >= 1 && m <= 12) return { year: y, month: m }
  const now = new Date(Date.now() + 5 * 3600_000) // PKT
  return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 }
}

async function planOr404(req, res) {
  if (!isId(req.params.id)) { res.status(404).json({ error: 'Plan not found' }); return null }
  const plan = await TestDayPlan.findById(req.params.id)
  if (!plan) { res.status(404).json({ error: 'Plan not found' }); return null }
  return plan
}

// GET /?year&month — the month's plan (or the suggested date when none yet).
export async function getPlan(req, res) {
  try {
    const { year, month } = monthOf(req.query)
    const suggested = await testDateFor(year, month)
    const plan = await TestDayPlan.findOne({ year, month })
    // The holidays let the date box refuse a day off before the server has to.
    res.json({ year, month, suggestedDate: suggested, holidays: await testDayHolidays(), plan: plan ? await planView(plan) : null })
  } catch (err) { fail(res, err) }
}

// POST /shuffle { year, month, date? } — build or rebuild the draft.
export async function shufflePlan(req, res) {
  try {
    const { year, month } = monthOf(req.body || {})
    const date = req.body?.date
    if (date && !DAY.test(date)) return res.status(400).json({ error: 'Pick a date', code: 'bad_date' })
    const plan = await shuffle({ year, month, date, userId: req.userId })
    await logActivity({ level: 'info', category: 'assessment', action: 'test_day_shuffled', message: `Test day ${plan.date}: ${plan.rows.length} students shuffled`, req })
    res.json(await planView(plan))
  } catch (err) { fail(res, err) }
}

// GET /:id/rows/:rowId/options — tutors for the picker, free ones first.
export async function rowOptions(req, res) {
  try {
    const plan = await planOr404(req, res); if (!plan) return
    res.json({ tutors: await optionsFor(plan, req.params.rowId) })
  } catch (err) { fail(res, err) }
}

// PATCH /:id/rows/:rowId { testTutorId | null }
export async function updateRow(req, res) {
  try {
    const plan = await planOr404(req, res); if (!plan) return
    const id = req.body?.testTutorId
    if (id && !isId(id)) return res.status(400).json({ error: 'Choose a tutor', code: 'bad_tutor' })
    await setTester(plan, req.params.rowId, id || null, req.userId)
    res.json(await planView(plan))
  } catch (err) { fail(res, err) }
}

// POST /:id/publish — tell the test tutors and the class tutors.
export async function publishPlan(req, res) {
  try {
    const plan = await planOr404(req, res); if (!plan) return
    await publish(plan, req.userId)
    await logActivity({ level: 'info', category: 'assessment', action: 'test_day_published', message: `Test day ${plan.date} published`, req })
    res.json(await planView(plan))
  } catch (err) { fail(res, err) }
}

// POST /:id/unpublish — back to a draft to change it.
export async function unpublishPlan(req, res) {
  try {
    const plan = await planOr404(req, res); if (!plan) return
    await unpublish(plan, req.userId)
    await logActivity({ level: 'info', category: 'assessment', action: 'test_day_unpublished', message: `Test day ${plan.date} taken back to a draft`, req })
    res.json(await planView(plan))
  } catch (err) { fail(res, err) }
}

// DELETE /:id — a draft only.
export async function deletePlan(req, res) {
  try {
    const plan = await planOr404(req, res); if (!plan) return
    if (plan.status === 'published') return res.status(409).json({ error: 'Take it back to a draft first', code: 'published' })
    await plan.deleteOne()
    res.json({ ok: true })
  } catch (err) { fail(res, err) }
}

// GET /due?days= — students with no exam lately.
export async function getDue(req, res) {
  try {
    const days = Number(req.query.days)
    res.json(await testDue(Number.isFinite(days) && days >= 7 && days <= 365 ? days : undefined))
  } catch (err) { fail(res, err) }
}

// GET /mine — the caller's test classes (as test tutor) and visitors to their classes.
export async function getMine(req, res) {
  try {
    if (!req.user.linkedTutorId) return res.json({ tests: [], visitors: [] })
    res.json(await mine(req.user.linkedTutorId))
  } catch (err) { fail(res, err) }
}
