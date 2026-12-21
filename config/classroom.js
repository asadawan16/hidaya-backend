/**
 * The video classroom's feature catalog and the entitlement gate.
 *
 * Two layers decide whether a classroom feature exists for the academy:
 *
 *   1. ENTITLEMENT — what has been paid for. The CLASSROOM_FEATURES env var on
 *      the backend host, a comma-separated list of the keys below (or `all`).
 *      Only whoever controls the deploy can change it. A feature that is not
 *      listed does not exist: /config and /settings leave it out, its endpoints
 *      refuse, and the AI worker is never asked to run it — the portal gives no
 *      hint that it was ever built. Unset = the classroom is off completely and
 *      the portal behaves exactly as it did before it was built.
 *
 *   2. SETTING — whether an entitled feature is switched on, plus its
 *      thresholds. ClassroomSettings in the DB, edited by `classroom.manage`
 *      on Live Classroom → Settings.
 *
 * Effective = entitled AND switched on AND (for everything but `classroom`
 * itself) the classroom is on. `features()` is the one place that works it out.
 */

export const CLASSROOM_FEATURES = [
  { key: 'classroom', label: 'Video classroom', group: 'core', requires: [], description: 'Classes inside the portal: video, audio, screen share, timer, class chat, raise hand, device check, waiting room.' },
  { key: 'attendance', label: 'Automatic attendance', group: 'core', requires: ['classroom'], description: 'Join and leave times on the class; the class starts when the tutor joins; late and missed marked by themselves; "student is waiting" alerts.' },
  { key: 'monitor', label: 'Live Classroom board', group: 'core', requires: ['classroom'], description: 'Every class live / waiting / not started, listen in without being seen, join a class, end a class, call history and reports.' },
  { key: 'whisper', label: 'Talk in the class', group: 'core', requires: ['classroom', 'monitor'], description: 'Someone listening in can speak to the tutor alone (the student hears nothing) or to the tutor and the student together.' },
  { key: 'silence_alert', label: 'Teacher not speaking alert', group: 'ai', requires: ['classroom'], description: 'Alerts admins when the tutor has not spoken for a few minutes while the student is in class.' },
  { key: 'cry_alert', label: 'Crying alert', group: 'ai', requires: ['classroom'], description: 'Listens for a child crying in the student\'s audio and alerts admins.' },
  { key: 'talk_time', label: 'Talk time', group: 'ai', requires: ['classroom'], description: 'How much the tutor and the student each spoke, and the longest silence, on every class report.' },
  { key: 'transcript', label: 'Class transcript', group: 'ai', requires: ['classroom'], description: 'Who said what, with times, on the class report; optional live captions in the room.' },
  { key: 'recording', label: 'Class recordings', group: 'ai', requires: ['classroom'], description: "The tutor's and the student's voices are recorded for quality checks and kept for up to 30 days. Everyone is told on the join page and in the class." },
  { key: 'summary', label: 'AI class summary', group: 'ai', requires: ['classroom', 'transcript'], description: 'A short write-up after each class: what was covered, how the student took part, what to follow up.' },
]

export const FEATURE_KEYS = CLASSROOM_FEATURES.map(f => f.key)

// The features the AI worker runs (it is told per room, in the room metadata).
export const AI_FEATURE_KEYS = ['silence_alert', 'cry_alert', 'talk_time', 'transcript', 'recording']

/**
 * The paid-for list, from the environment. Read on every call (it is a few
 * string operations) so a test can change process.env without a restart.
 * Unknown keys are ignored; `requires` is applied, so `summary` without
 * `transcript` is not entitled.
 */
export function entitledFeatures(env = process.env.CLASSROOM_FEATURES) {
  const raw = String(env || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  const listed = raw.includes('all') ? new Set(FEATURE_KEYS) : new Set(raw.filter(k => FEATURE_KEYS.includes(k)))
  const out = new Set()
  for (const f of CLASSROOM_FEATURES) {
    if (listed.has(f.key) && f.requires.every(r => listed.has(r))) out.add(f.key)
  }
  return out
}

export function isEntitled(key) {
  return entitledFeatures().has(key)
}

/**
 * Everything the media server needs. Without these the classroom can't run
 * even when it is paid for — `/config` reports `configured: false` and the
 * Settings tab says what's missing.
 */
export function livekitConfig() {
  const url = String(process.env.LIVEKIT_URL || '').trim().replace(/\/+$/, '')
  return {
    url, // wss://video.hidaya.online — what browsers connect to
    // The HTTP(S) origin of the same server, for the server API. Derived from the
    // wss:// URL unless set (LIVEKIT_API_URL lets a private address be used).
    apiUrl: String(process.env.LIVEKIT_API_URL || '').trim().replace(/\/+$/, '') || url.replace(/^ws(s?):\/\//, 'http$1://'),
    apiKey: String(process.env.LIVEKIT_API_KEY || '').trim(),
    apiSecret: String(process.env.LIVEKIT_API_SECRET || '').trim(),
  }
}

export function livekitConfigured() {
  const c = livekitConfig()
  return Boolean(c.url && c.apiKey && c.apiSecret)
}

/** The shared secret the AI worker authenticates with. Empty = AI ingest refused. */
export function aiSecret() {
  return String(process.env.CLASSROOM_AI_SECRET || '').trim()
}

/** Settings keys that switch each feature on (the feature exists only if entitled). */
const SETTING_FOR = {
  classroom: 'enabled',
  attendance: 'attendance.enabled',
  monitor: null, // a board, not behaviour — on whenever entitled
  whisper: 'whisper.enabled',
  silence_alert: 'silenceAlert.enabled',
  cry_alert: 'cryAlert.enabled',
  talk_time: 'talkTime.enabled',
  transcript: 'transcript.enabled',
  summary: 'summary.enabled',
  recording: 'recording.enabled',
}

function readPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

/**
 * Effective feature map for a settings document: `{ classroom: true, … }`, with
 * only ENTITLED keys present at all. Non-entitled features are absent, not
 * `false`, so nothing downstream can even list them.
 */
export function features(settings) {
  const entitled = entitledFeatures()
  const out = {}
  const classroomOn = entitled.has('classroom') && Boolean(settings?.enabled)
  for (const f of CLASSROOM_FEATURES) {
    if (!entitled.has(f.key)) continue
    const path = SETTING_FOR[f.key]
    const switched = path == null ? true : Boolean(readPath(settings, path))
    out[f.key] = f.key === 'classroom'
      ? classroomOn
      : classroomOn && switched && f.requires.every(r => r === 'classroom' || out[r])
  }
  return out
}

/** The catalog rows for the Settings tab — entitled features only. */
export function entitledCatalog() {
  const entitled = entitledFeatures()
  return CLASSROOM_FEATURES.filter(f => entitled.has(f.key))
}

// Video quality presets. The browser publishes with these; the server allowance
// (Lightsail) is sized for `standard`.
export const VIDEO_PRESETS = {
  saver: { label: 'Data saver', width: 640, height: 360, maxBitrate: 450_000, fps: 20 },
  standard: { label: 'Standard', width: 960, height: 540, maxBitrate: 800_000, fps: 24 },
  hd: { label: 'HD', width: 1280, height: 720, maxBitrate: 1_400_000, fps: 30 },
}

// Crying-detector sensitivity → how many of the last `of` 0.975 s windows must
// score above `threshold`. Sent to the worker per room.
export const CRY_SENSITIVITY = {
  low: { threshold: 0.6, hits: 5, of: 8 },
  medium: { threshold: 0.45, hits: 4, of: 8 },
  high: { threshold: 0.3, hits: 3, of: 8 },
}

// LiveKit identities carry the role, so attendance and the AI never guess.
// `tester:` = the monthly test day's test tutor (D3): joins the student's class
// visibly, seen and heard by everyone, but runs nothing in the room.
export const IDENTITY_PREFIX = { tutor: 'tutor:', student: 'student:', observer: 'obs:', tester: 'tester:', ai: 'ai:' }

export function kindOfIdentity(identity) {
  const s = String(identity || '')
  if (s.startsWith(IDENTITY_PREFIX.tutor)) return 'tutor'
  if (s.startsWith(IDENTITY_PREFIX.student)) return 'student'
  if (s.startsWith(IDENTITY_PREFIX.observer)) return 'observer'
  if (s.startsWith(IDENTITY_PREFIX.tester)) return 'tester'
  if (s.startsWith(IDENTITY_PREFIX.ai)) return 'ai'
  return 'other'
}

export const roomNameFor = (sessionId) => `cls_${sessionId}`
export const sessionIdFromRoom = (room) => (String(room || '').startsWith('cls_') ? String(room).slice(4) : null)
