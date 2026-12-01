import { Router } from 'express'
import { portalAuth, requirePermission, requireAnyPermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import {
  getLessons, listWords, createWord, updateWord, deleteWord,
  getPractice, submitPractice, getMine,
  createTest, listTests, revokeTest, getStudentResults,
} from '../controllers/portalLearningController.js'

// Letter-joining game (Phase 2 C1) — see controllers/portalLearningController.js.
const router = Router()
router.use(portalAuth)

// Anyone signed in can play; only a student account's rounds are saved.
router.get('/practice', getPractice)
router.post('/practice', submitPractice)
router.get('/mine', getMine)

router.get('/lessons', requireAnyPermission('learning.manage', 'learning.assign'), denyStudentAccounts, getLessons)
router.get('/words', requireAnyPermission('learning.manage', 'learning.assign'), denyStudentAccounts, listWords)
router.post('/words', requirePermission('learning.manage'), denyStudentAccounts, createWord)
router.patch('/words/:id', requirePermission('learning.manage'), denyStudentAccounts, updateWord)
router.delete('/words/:id', requirePermission('learning.manage'), denyStudentAccounts, deleteWord)

router.get('/tests', requirePermission('learning.assign'), denyStudentAccounts, listTests)
router.post('/tests', requirePermission('learning.assign'), denyStudentAccounts, createTest)
router.post('/tests/:id/revoke', requirePermission('learning.assign'), denyStudentAccounts, revokeTest)
router.get('/students/:studentId/results', requirePermission('learning.assign'), denyStudentAccounts, getStudentResults)

export default router
