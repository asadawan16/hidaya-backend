import { Router } from 'express'
import { portalAuth, requirePermission, requireAnyPermission } from '../middleware/portalAuth.js'
import {
  listLessons, createLesson, getLesson,
  listPermanentLessons, submitPermanentLesson,
  approvePermanentLesson, rejectPermanentLesson, deletePermanentLesson,
  getStudentProgress, getStudentCurriculumView, getStudentLessonHistory,
  getNextLesson, getTodayForStudent, updateStudentLessonState, getLessonSettings, updateLessonSettings, getAutoMissedPreview, getLessonSummary, getLessonForecast,
  getRevision, addRevision, overrideRevision, removeRevision,
} from '../controllers/portalLessonController.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  getPlan, putPlan, deletePlan, listAllPlans, getRequests, postRequest, approveRequest, rejectRequest, deleteRequest,
} from '../controllers/portalLessonPlanController.js'

const router = Router()
router.use(portalAuth)

// Daily lessons
router.get('/', requirePermission('lesson.read'), listLessons)
router.post('/', requirePermission('lesson.log'), createLesson)

// Permanent lessons — MUST be before /:id to avoid "permanent" being cast as ObjectId
router.get('/permanent', requirePermission('lesson.read'), listPermanentLessons)
router.post('/permanent', requirePermission('lesson.log'), submitPermanentLesson)
router.post('/permanent/:id/approve', requirePermission('lesson.approve'), approvePermanentLesson)
router.post('/permanent/:id/reject', requirePermission('lesson.approve'), rejectPermanentLesson)
// Approvers delete any; a tutor only their own unapproved one (checked in the handler)
router.delete('/permanent/:id', requireAnyPermission('lesson.approve', 'lesson.log'), deletePermanentLesson)

// Student progress
router.get('/progress/:studentId', requirePermission('lesson.read'), getStudentProgress)
router.get('/curriculum-view/:studentId', requirePermission('lesson.read'), getStudentCurriculumView)
// Daily-lesson history for one student — powers the student's own My Progress page
router.get('/revision/:studentId', requirePermission('lesson.read'), getRevision)
router.post('/revision/:studentId', requirePermission('lesson.log'), denyStudentAccounts, addRevision)
router.patch('/revision/:studentId/:itemId', requirePermission('lesson.log'), denyStudentAccounts, overrideRevision)
router.delete('/revision/:studentId/:itemId', requirePermission('lesson.log'), denyStudentAccounts, removeRevision)
router.get('/forecast/:studentId', requirePermission('lesson.read'), getLessonForecast)
router.get('/summary/:studentId', requirePermission('lesson.read'), getLessonSummary)
router.get('/history/:studentId', requirePermission('lesson.read'), getStudentLessonHistory)

// Single lesson by ID — AFTER all specific routes
// Phase 2 class flow — before '/:id' so the words aren't read as ids.
router.get('/next/:studentId', requirePermission('lesson.log'), denyStudentAccounts, getNextLesson)
router.get('/today', getTodayForStudent)
router.put('/state/:studentId', requirePermission('lesson.log'), denyStudentAccounts, updateStudentLessonState)
router.get('/settings/missed-preview', requirePermission('lesson.settings'), denyStudentAccounts, getAutoMissedPreview)
router.get('/settings', requireAnyPermission('lesson.log', 'lesson.settings'), denyStudentAccounts, getLessonSettings)
router.put('/settings', requirePermission('lesson.settings'), denyStudentAccounts, updateLessonSettings)

// The lesson setup (Dec 2026): set in the first class, changed by lesson.plan.
router.get('/plans', requirePermission('lesson.plan'), denyStudentAccounts, listAllPlans)
router.get('/plan-requests', requirePermission('lesson.plan'), denyStudentAccounts, getRequests)
router.post('/plan-requests/:id/approve', requirePermission('lesson.plan'), denyStudentAccounts, approveRequest)
router.post('/plan-requests/:id/reject', requirePermission('lesson.plan'), denyStudentAccounts, rejectRequest)
router.delete('/plan-requests/:id', requireAnyPermission('lesson.log', 'lesson.plan'), denyStudentAccounts, deleteRequest)
router.get('/plan/:studentId', requireAnyPermission('lesson.log', 'lesson.plan'), denyStudentAccounts, getPlan)
router.put('/plan/:studentId', requireAnyPermission('lesson.log', 'lesson.plan'), denyStudentAccounts, putPlan)
router.delete('/plan/:studentId', requirePermission('lesson.plan'), denyStudentAccounts, deletePlan)
router.post('/plan/:studentId/requests', requirePermission('lesson.log'), denyStudentAccounts, postRequest)

router.get('/:id', requirePermission('lesson.read'), getLesson)

export default router
