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

router.get('/:id', requirePermission('lesson.read'), getLesson)

export default router
