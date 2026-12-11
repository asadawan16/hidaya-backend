import { Router } from 'express'
import { portalAuth, requirePermission, requireAnyPermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  getConfig, getMine, join, wallJoin, getLive, listCalls, getCall, regenerateSummary, ackAlert, endCall,
  getSettings, updateSettings, studentCalls, qcActivity, qcMembers, updateMeetBackup,
  listRecordings, getRecordingUrl,
} from '../controllers/portalClassroomController.js'

// The video classroom, portal side. Joining is open to any signed-in user but
// the controller only lets in the class's own tutor, its own student account,
// and classroom.monitor holders (listen in / join visibly). Everything answers
// 404 classroom_off while the classroom is not entitled (config/classroom.js).
const router = Router()
router.use(portalAuth)

router.get('/config', getConfig)
router.get('/mine', getMine)
router.post('/sessions/:id/join', join)
router.post('/sessions/:id/wall', requirePermission('classroom.monitor', 'classroom.listen'), denyStudentAccounts, wallJoin)

router.get('/live', requirePermission('classroom.monitor'), denyStudentAccounts, getLive)
router.get('/calls', denyStudentAccounts, listCalls)
router.get('/calls/:id', denyStudentAccounts, getCall)
router.post('/calls/:id/summary', requirePermission('classroom.monitor'), denyStudentAccounts, regenerateSummary)
router.post('/calls/:id/alerts/:alertId/ack', requirePermission('classroom.monitor'), denyStudentAccounts, ackAlert)
router.post('/calls/:id/end', requirePermission('classroom.monitor'), denyStudentAccounts, endCall)
router.get('/students/:id/calls', requirePermission('classroom.monitor'), denyStudentAccounts, studentCalls)

// Class recordings: listeners only.
router.get('/recordings', requirePermission('classroom.listen'), denyStudentAccounts, listRecordings)
router.get('/recordings/:callId/:partId/url', requirePermission('classroom.listen'), denyStudentAccounts, getRecordingUrl)

router.get('/qc-activity', requirePermission('classroom.monitor'), denyStudentAccounts, qcActivity)
router.get('/qc-members', denyStudentAccounts, qcMembers)
router.get('/settings', requirePermission('classroom.manage'), denyStudentAccounts, getSettings)
router.put('/settings', requirePermission('classroom.manage'), denyStudentAccounts, updateSettings)
// The Google Meet backup switch (Class Links page): either permission is enough.
router.put('/meet-backup', requireAnyPermission('classroom.manage', 'class_link.manage'), denyStudentAccounts, updateMeetBackup)

export default router
