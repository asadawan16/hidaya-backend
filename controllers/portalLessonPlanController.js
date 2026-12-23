import mongoose from 'mongoose'
import StudentLessonState from '../models/StudentLessonState.js'
import Student from '../models/Student.js'
import {
  PlanError, planView, suggestPlan, savePlan, resetPlan, listPlans, currentPlaces, listRequests, createRequest, decideRequest, cancelRequest, ladderView,
} from '../services/lessonPlan.js'
import { logActivity } from '../utils/activityLogger.js'

// /api/portal/lessons/plan… — the lesson setup (Dec 2026 feedback). The tutor
// sets it in the first class; afterwards only `lesson.plan` holders change it,
// or approve a tutor's request to change the amount per lesson.

const oid = (v) => mongoose.isValidObjectId(String(v || ''))
const canManage = (req) => Boolean(req.userPermissions?.has('lesson.plan'))
const who = (req) => req.user?.displayName || req.user?.email || ''
function fail(res, err, what) {
  if (err instanceof PlanError) return res.status(err.status).json({ error: err.message, code: err.code || undefined })
  console.error(`${what} error:`, err)
  return res.status(500).json({ error: 'Server error' })
}

// GET /plan/:studentId — the setup, the form's suggestions, pending requests.
export async function getPlan(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    const student = await Student.findById(req.params.studentId).select('name rollNo').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })
    const state = await StudentLessonState.findOne({ studentId: student._id }).lean()
    const plan = planView(state)
    const [suggestion, requests, ladder] = await Promise.all([
      !plan.setup || req.query.suggest === '1' ? suggestPlan(student._id) : null,
      listRequests({ status: 'pending', studentId: student._id }),
      ladderView(student._id),
    ])
    // Where the student is now, per subject: the office's form starts there, so
    // saving a change never sends anyone back to the first start.
    const current = plan.setup && canManage(req) ? await currentPlaces(student._id, state) : null
    res.json({ student: { id: String(student._id), name: student.name, rollNo: student.rollNo || '' }, plan, suggestion, current, requests, ladder, canManage: canManage(req) })
  } catch (err) { fail(res, err, 'Lesson plan') }
}

// PUT /plan/:studentId — first setup (any lesson logger) or a change (lesson.plan).
export async function putPlan(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    const plan = await savePlan(req.params.studentId, req.body || {}, { userId: req.user._id, canManage: canManage(req) })
    logActivity({ level: 'info', category: 'portal', action: 'lesson_plan_saved', message: `Lesson setup saved for student ${req.params.studentId}`, req, meta: { studentId: req.params.studentId } }).catch(() => {})
    res.json({ plan })
  } catch (err) { fail(res, err, 'Save lesson plan') }
}

// GET /plans?q=&tutorId=&status=all|set|not_set&page= (lesson.plan) — every
// active student's setup, for the Lesson setup page.
export async function listAllPlans(req, res) {
  try {
    const { q, tutorId, status, page, limit } = req.query
    res.json(await listPlans({ q, tutorId, status, page, limit }))
  } catch (err) { fail(res, err, 'Lesson setups') }
}

// DELETE /plan/:studentId (lesson.plan) — the next class asks for the setup again.
export async function deletePlan(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    const plan = await resetPlan(req.params.studentId)
    logActivity({ level: 'warn', category: 'portal', action: 'lesson_plan_reset', message: `Lesson setup reset for student ${req.params.studentId}`, req, meta: { studentId: req.params.studentId } }).catch(() => {})
    res.json({ plan })
  } catch (err) { fail(res, err, 'Reset lesson plan') }
}

// GET /plan-requests?status=pending|approved|rejected|all (lesson.plan)
export async function getRequests(req, res) {
  try {
    res.json({ requests: await listRequests({ status: String(req.query.status || 'pending') }) })
  } catch (err) { fail(res, err, 'Lesson plan requests') }
}

// POST /plan/:studentId/requests { subject, to, reason } — a tutor asks.
export async function postRequest(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    const r = await createRequest(req.params.studentId, req.body || {}, { userId: req.user._id, userName: who(req), tutorId: req.user.linkedTutorId })
    res.status(201).json(r)
  } catch (err) { fail(res, err, 'Lesson plan request') }
}

// POST /plan-requests/:id/approve|reject { note } (lesson.plan)
export const approveRequest = (req, res) => decide(req, res, true)
export const rejectRequest = (req, res) => decide(req, res, false)
async function decide(req, res, approve) {
  try {
    res.json(await decideRequest(req.params.id, approve, { userId: req.user._id, userName: who(req), note: req.body?.note }))
  } catch (err) { fail(res, err, 'Decide lesson plan request') }
}

// DELETE /plan-requests/:id — the tutor takes their request back (or the office clears it).
export async function deleteRequest(req, res) {
  try {
    res.json(await cancelRequest(req.params.id, { userId: req.user._id, canManage: canManage(req) }))
  } catch (err) { fail(res, err, 'Cancel lesson plan request') }
}
