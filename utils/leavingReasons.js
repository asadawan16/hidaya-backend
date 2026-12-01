// Why a student left (Phase 2, D4). Required whenever a student is set to
// "left"; rows from before the field are backfilled to `unknown`.
export const LEAVING_REASONS = [
  { key: 'fees', label: 'Fees' },
  { key: 'timing', label: 'Class timing' },
  { key: 'tutor', label: 'Tutor' },
  { key: 'moved', label: 'Moved / no time' },
  { key: 'finished', label: 'Finished the course' },
  { key: 'health', label: 'Health' },
  { key: 'other', label: 'Other' },
  { key: 'unknown', label: 'Not known' },
]
export const LEAVING_REASON_KEYS = LEAVING_REASONS.map(r => r.key)
