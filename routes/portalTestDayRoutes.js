import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  getPlan, shufflePlan, rowOptions, updateRow, publishPlan, unpublishPlan, deletePlan, getDue, getMine,
} from '../controllers/portalTestDayController.js'

// Monthly test day (Phase 2 D3) — see controllers/portalTestDayController.js.
const router = Router()
router.use(portalAuth, denyStudentAccounts)

router.get('/mine', getMine)
router.get('/due', requirePermission('student.read'), getDue)
router.get('/', requirePermission('student.read'), getPlan)
router.post('/shuffle', requirePermission('schedule.manage'), shufflePlan)
router.get('/:id/rows/:rowId/options', requirePermission('schedule.manage'), rowOptions)
router.patch('/:id/rows/:rowId', requirePermission('schedule.manage'), updateRow)
router.post('/:id/publish', requirePermission('schedule.manage'), publishPlan)
router.post('/:id/unpublish', requirePermission('schedule.manage'), unpublishPlan)
router.delete('/:id', requirePermission('schedule.manage'), deletePlan)

export default router
