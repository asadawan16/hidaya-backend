import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { getStudentReport, getBulkReportData, getTutorPerformance, getWeakStudents, getAbsences, getRetention } from '../controllers/portalReportController.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'

const router = Router()
router.use(portalAuth)

router.get('/student/:studentId', requirePermission('report.read'), getStudentReport)
router.post('/bulk', requirePermission('report.generate'), getBulkReportData)
router.get('/tutor-performance', requirePermission('report.read'), getTutorPerformance)
router.get('/weak-students', requirePermission('report.read'), denyStudentAccounts, getWeakStudents)
router.get('/retention', requirePermission('report.generate'), denyStudentAccounts, getRetention)
router.get('/absences', requirePermission('report.read'), denyStudentAccounts, getAbsences)

export default router
