import { Router } from 'express'
import { submitApplication } from '../controllers/portalHiringController.js'

// PUBLIC (no login): the careers form, /careers. Rate-limited in index.js.
const router = Router()
router.post('/', submitApplication)

export default router
