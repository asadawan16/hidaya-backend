import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  listApplications, getApplication, createApplication, updateApplication, moveStage, addTestResult,
  presignDocument, attachDocument, documentUrl, removeDocument, createCandidateAccount, hire,
  getTrainingSettings, saveTrainingSettings,
} from '../controllers/portalHiringController.js'

// Tutor hiring pipeline (Phase 2 D6) — see controllers/portalHiringController.js.
const router = Router()
router.use(portalAuth, denyStudentAccounts)

router.get('/', requirePermission('hiring.read'), listApplications)
router.post('/', requirePermission('hiring.manage'), createApplication)
// What the Training stage asks of a candidate (before /:id)
router.get('/training-settings', requirePermission('hiring.read'), getTrainingSettings)
router.put('/training-settings', requirePermission('hiring.manage'), saveTrainingSettings)
router.get('/:id', requirePermission('hiring.read'), getApplication)
router.patch('/:id', requirePermission('hiring.manage'), updateApplication)
router.post('/:id/stage', requirePermission('hiring.manage'), moveStage)
router.post('/:id/tests', requirePermission('hiring.manage'), addTestResult)
router.post('/:id/documents/presign', requirePermission('hiring.manage'), presignDocument)
router.post('/:id/documents', requirePermission('hiring.manage'), attachDocument)
router.get('/:id/documents/:docId', requirePermission('hiring.read'), documentUrl)
router.delete('/:id/documents/:docId', requirePermission('hiring.manage'), removeDocument)
router.post('/:id/candidate-account', requirePermission('hiring.manage'), createCandidateAccount)
router.post('/:id/hire', requirePermission('hiring.manage'), hire)

export default router
