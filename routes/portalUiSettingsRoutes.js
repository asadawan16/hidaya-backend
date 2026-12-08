import { Router } from 'express'
import { portalAuth, requirePermission } from '../middleware/portalAuth.js'
import { denyStudentAccounts } from '../middleware/studentScope.js'
import PortalUiSettings, { NAV_LAYOUTS } from '../models/PortalUiSettings.js'

/*
 * /api/portal/ui-settings — portal-wide look-and-feel defaults.
 * GET: any staff account (the layout menu shows which one is the default).
 * PUT { staffNavLayout }: role.update holders (the super admin by default).
 */
const router = Router()
router.use(portalAuth, denyStudentAccounts)

const view = (s) => ({ staffNavLayout: s.staffNavLayout, updatedAt: s.updatedAt })

router.get('/', async (req, res) => {
  try { res.json(view(await PortalUiSettings.getSettings())) } catch (e) { res.status(500).json({ message: e.message }) }
})

router.put('/', requirePermission('role.update'), async (req, res) => {
  try {
    const { staffNavLayout } = req.body || {}
    if (!NAV_LAYOUTS.includes(staffNavLayout)) return res.status(400).json({ message: 'Unknown layout' })
    await PortalUiSettings.getSettings()
    const s = await PortalUiSettings.findOneAndUpdate({ key: 'default' }, { staffNavLayout, updatedBy: req.user._id }, { new: true })
    res.json(view(s))
  } catch (e) { res.status(500).json({ message: e.message }) }
})

export default router
