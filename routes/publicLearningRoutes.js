import { Router } from 'express'
import { getPublicTest, startPublicTest, finishPublicTest } from '../controllers/portalLearningController.js'

// PUBLIC (no login): a letter-joining test sent as a link, /test/<token>.
// The token is the credential. Rate-limited in index.js.
const router = Router()
router.get('/t/:token', getPublicTest)
router.post('/t/:token/start', startPublicTest)
router.post('/t/:token/finish', finishPublicTest)

export default router
