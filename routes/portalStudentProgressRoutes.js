import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  listProgressStudents,
  getStudentProgressDetail,
  getStudentClasses,
  getStudentLessons,
  getStudentSummary,
  getAttention,
  getStudentForecast,
  notifyTutorAboutStudent,
} from '../controllers/portalStudentProgressController.js'

const router = Router()

router.use(portalAuth)

router.get('/', requirePermission('student_progress.read'), listProgressStudents)
router.get('/attention', requirePermission('student_progress.read'), denyStudentAccounts, getAttention)
// The office only (student.read = sees every student; tutors don't hold it).
router.post('/:id/notify-tutor', requirePermission('student_progress.read', 'student.read'), denyStudentAccounts, notifyTutorAboutStudent)
router.get('/:id/forecast', requirePermission('student_progress.read'), getStudentForecast)
router.get('/:id/summary', requirePermission('student_progress.read'), getStudentSummary)
router.get('/:id/classes', requirePermission('student_progress.read'), getStudentClasses)
router.get('/:id/lessons', requirePermission('student_progress.read'), getStudentLessons)
router.get('/:id', requirePermission('student_progress.read'), getStudentProgressDetail)

export default router
