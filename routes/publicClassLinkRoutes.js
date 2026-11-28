import { Router } from 'express'
import {
  getPublicClassLinks, trackClassLinkClick,
  getPublicStudentClassLink, trackStudentClassLinkClick,
} from '../controllers/publicClassLinkController.js'
import { studentLinkClassroom, studentLinkJoin } from '../controllers/classroomController.js'

// PUBLIC — no auth. Backs the shareable /class-links board and the per-student
// /my-class/:token pages (rate limited in index.js).
const router = Router()

router.get('/public', getPublicClassLinks)
router.get('/student/:token', getPublicStudentClassLink)
router.post('/student/:token/click', trackStudentClassLinkClick)
// The video classroom from the same page (only answers when it is entitled).
router.get('/student/:token/classroom', studentLinkClassroom)
router.post('/student/:token/classroom/join', studentLinkJoin)
router.post('/:id/click', trackClassLinkClick)

export default router
