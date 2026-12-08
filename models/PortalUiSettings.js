import mongoose from 'mongoose'

/*
 * Singleton (key: 'default') for portal-wide look-and-feel defaults.
 *
 * `staffNavLayout` is the navigation layout office staff (admins, principal,
 * coordinators, QC) get until they pick their own from the header's layout
 * menu. Tutors and students keep their own screens and are never affected.
 * A person's own choice lives in their browser; this is only the default.
 */
export const NAV_LAYOUTS = ['workspaces', 'grouped', 'topbar', 'hubs', 'favourites', 'classic']

const portalUiSettingsSchema = new mongoose.Schema({
  key: { type: String, default: 'default', unique: true },
  staffNavLayout: { type: String, enum: NAV_LAYOUTS, default: 'workspaces' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true })

portalUiSettingsSchema.statics.getSettings = async function getSettings() {
  let doc = await this.findOne({ key: 'default' })
  if (!doc) {
    try { doc = await this.create({ key: 'default' }) } catch { doc = await this.findOne({ key: 'default' }) }
  }
  return doc
}

export default mongoose.model('PortalUiSettings', portalUiSettingsSchema)
