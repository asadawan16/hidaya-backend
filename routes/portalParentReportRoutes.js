import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  listReports, generate, getReport, updateReport, redraftReport, approveReport, unapproveReport, markSent, deleteReport,
  saveSettings, myReports,
} from '../controllers/portalParentReportController.js'

// Monthly parent reports (Phase 2 D1) — see controllers/portalParentReportController.js.
const router = Router()
router.use(portalAuth)

// A student account's own approved reports (My Progress).
router.get('/mine', myReports)

router.use(denyStudentAccounts)
router.get('/', requirePermission('report.read'), listReports)
router.post('/generate', requirePermission('report.generate'), generate)
router.put('/settings', requirePermission('report.generate'), saveSettings)
router.get('/:id', requirePermission('report.read'), getReport)
router.patch('/:id', requirePermission('report.read'), updateReport)
router.post('/:id/redraft', requirePermission('report.read'), redraftReport)
router.post('/:id/approve', requirePermission('report.generate'), approveReport)
router.post('/:id/unapprove', requirePermission('report.generate'), unapproveReport)
router.post('/:id/sent', requirePermission('report.generate'), markSent)
router.delete('/:id', requirePermission('report.generate'), deleteReport)

export default router
