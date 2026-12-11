import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import { getPulse, getBrief } from '../services/academyPulse.js'

/*
 * /api/portal/pulse — Academy Pulse, the owner's command centre (pulse.view).
 * GET /        the whole snapshot (cached ~20 s; ?fresh=1 rebuilds it)
 * GET /brief   the short briefing on top — AI-written from the snapshot's
 *              numbers, or written from them by rules when the AI is off
 *              (cached 15 min; ?refresh=1 asks for a new one, at most once a minute)
 * Read-only: nothing here changes data.
 */
const router = Router()
router.use(portalAuth, denyStudentAccounts, requirePermission('pulse.view'))

router.get('/', async (req, res) => {
  try {
    res.json(await getPulse({ fresh: req.query.fresh === '1' }))
    // Start the briefing now, so it is usually written by the time it is asked for.
    getBrief().catch(() => {})
  } catch (err) {
    console.error('Pulse error:', err)
    res.status(500).json({ error: 'Could not load the academy pulse' })
  }
})

router.get('/brief', async (req, res) => {
  try {
    res.json(await getBrief({ refresh: req.query.refresh === '1' }))
  } catch (err) {
    console.error('Pulse brief error:', err)
    res.status(500).json({ error: 'Could not write the briefing' })
  }
})

export default router
