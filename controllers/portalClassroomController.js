import ClassCall from '../models/ClassCall.js'
import ClassSession from '../models/ClassSession.js'
import ClassSlot from '../models/ClassSlot.js'
import ClassTranscriptLine from '../models/ClassTranscriptLine.js'
import ClassroomSettings from '../models/ClassroomSettings.js'
import Student from '../models/Student.js'
import TutorProfile from '../models/TutorProfile.js'
import User from '../models/User.js'
import { isStudentAccount } from '../middleware/studentScope.js'
import { entitledCatalog, entitledFeatures, livekitConfigured, aiSecret, VIDEO_PRESETS } from '../config/classroom.js'
import {
  loadState, joinSession, tutorInRollout, sessionTimes, joinWindow, ClassroomError,
  generateSummary, finishCall, pingMonitors, msPresent, minutesPresent, usersWithPermission, rankForNow,
  meetBackupOn, setMeetBackup, joinWall,
} from '../services/classroom.js'
import * as livekit from '../services/livekit.js'
import { isTesterFor } from '../services/testDay.js'
import { currentShiftDate } from './portalScheduleController.js'
import { logActivity } from '../utils/activityLogger.js'
import { recordingStore } from '../config/recordingStore.js'
import { listRecordings as listRecordingRows, recordingUrl, recordingsView, applyRetention } from '../services/classRecordings.js'

/**
 * Portal side of the video classroom (/api/portal/classroom). The rules live in
 * services/classroom.js; this file checks who is asking and shapes replies.
 * Every route answers 404 `classroom_off` when the classroom isn't entitled —
 * to the portal it simply doesn't exist.
 */

function fail(res, err, fallback = 'Server error') {
  if (err instanceof ClassroomError) {
    const { code, message, status, ...extra } = err
    return res.status(status).json({ error: message, code, ...extra })
  }
  if (err?.status) return res.status(err.status).json({ error: err.message })
  console.error('[classroom]', err)
  return res.status(500).json({ error: fallback })
}

const isMonitor = (req) => req.userPermissions?.has('classroom.monitor')
const isManager = (req) => req.userPermissions?.has('classroom.manage')
// Listening in (unseen) or joining a class you don't teach — a quality audit.
const canListen = (req) => req.userPermissions?.has('classroom.monitor') && req.userPermissions?.has('classroom.listen')

async function requireOn(res) {
  const state = await loadState()
  if (!entitledFeatures().has('classroom')) {
    res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    return null
  }
  return state
}

// GET /config — what this person's portal should show. Safe for everyone.
export async function getConfig(req, res) {
  try {
    const state = await loadState()
    const entitled = entitledFeatures()
    if (!entitled.has('classroom')) return res.json({ available: false })
    const s = state.settings
    const out = {
      available: state.on && state.configured,
      configured: state.configured,
      features: state.features,
      videoQuality: s.videoQuality,
    }
    out.meetBackup = await meetBackupView(s)
    if (req.user.linkedTutorId) out.inRollout = tutorInRollout(s, req.user.linkedTutorId)
    // Meet backup on: nobody teaches in the classroom, so every list, pop-up
    // and Join button falls back to the class's Meet link.
    if (out.meetBackup.on) {
      out.rollout = 'pilot'
      if (!isStudentAccount(req)) out.pilotTutorIds = []
      else out.classroomTutorIds = []
    } else if (!isStudentAccount(req)) {
      // Staff lists decide per row; students never get the pilot list — only
      // which of their OWN tutors teach in the classroom.
      out.rollout = s.rollout
      out.pilotTutorIds = (s.pilotTutorIds || []).map(String)
    } else {
      // "Everyone" is no secret, and covers a substitute or make-up tutor too.
      out.rollout = s.rollout
      // Plus whoever teaches their classes this shift: a cover tutor
      // (services/classCover.js) decides where that one class happens.
      const shift = currentShiftDate()
      const from = new Date(`${shift}T00:00:00Z`)
      const [slots, today] = await Promise.all([
        ClassSlot.find({ studentId: req.user.linkedStudentId, active: true }).select('tutorId').lean(),
        ClassSession.find({ studentId: req.user.linkedStudentId, date: { $gte: from, $lt: new Date(from.getTime() + 2 * 86400_000) } }).select('tutorId').lean(),
      ])
      out.classroomTutorIds = [...new Set([...slots, ...today].map(x => String(x.tutorId)))].filter(id => tutorInRollout(s, id))
    }
    out.canMonitor = Boolean(isMonitor(req) && state.features.monitor)
    out.canListen = Boolean(canListen(req) && state.features.monitor)
    out.canManage = Boolean(isManager(req))
    res.json(out)
  } catch (err) { fail(res, err) }
}

async function meetBackupView(s) {
  const mb = s.meetBackup || {}
  let changedByName = ''
  if (mb.changedBy) {
    const u = await User.findById(mb.changedBy).select('displayName email').lean()
    changedByName = u?.displayName || u?.email || ''
  }
  return { on: meetBackupOn(s), changedAt: mb.changedAt || null, changedByName }
}

// PUT /meet-backup { on } — the one switch that sends every class to its Google
// Meet link (the video server has a problem) and back. classroom.manage or
// class_link.manage; students refused by the route.
export async function updateMeetBackup(req, res) {
  try {
    if (!entitledFeatures().has('classroom')) return res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'Say whether the Google Meet backup should be on or off', code: 'bad_request' })
    const out = await setMeetBackup(req.body.on, req.user._id)
    if (out.changed) {
      const who = req.user.displayName || req.user.email
      await logActivity({
        level: 'warning', category: 'portal', action: out.on ? 'classroom_meet_backup_on' : 'classroom_meet_backup_off',
        message: out.on ? `Google Meet backup switched ON by ${who}: every class uses its Meet link` : `Google Meet backup switched OFF by ${who}: classes are back in the portal`,
        req, meta: { on: out.on, callsTold: out.told },
      })
    }
    const state = await loadState()
    res.json({ meetBackup: await meetBackupView(state.settings), changed: out.changed, callsTold: out.told })
  } catch (err) { fail(res, err) }
}

// GET /mine — the caller's own classroom class now or next (tutor or student account).
export async function getMine(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.on) return res.json({ sessions: [] })
    const shift = currentShiftDate()
    const from = new Date(`${shift}T00:00:00Z`)
    const to = new Date(from.getTime() + 2 * 86400_000)
    // A class the classroom marked missed is still open for a late student.
    const q = { date: { $gte: from, $lt: to }, $or: [{ status: { $in: ['scheduled', 'started'] } }, { status: 'missed', missedBy: 'classroom' }] }
    if (isStudentAccount(req)) q.studentId = req.user.linkedStudentId
    else if (req.user.linkedTutorId) q.tutorId = req.user.linkedTutorId
    else return res.json({ sessions: [] })
    const sessions = await ClassSession.find(q).populate('studentId', 'name rollNo').populate('tutorId', 'name').lean()
    const now = Date.now()
    // The class on now first (not the earliest still open), so back-to-back
    // classes never send anyone into the one that just finished.
    const out = rankForNow(sessions
      .filter(s => tutorInRollout(state.settings, s.tutorId?._id))
      .map(s => ({ s, w: joinWindow(s, state.settings) }))
      .filter(x => x.w && x.w.closesMs > now), now)
      .slice(0, 10)
      .map(({ s, w }) => ({
        sessionId: String(s._id),
        studentName: s.studentId?.name || '',
        tutorName: s.tutorId?.name || '',
        startsAt: new Date(w.startMs).toISOString(),
        endsAt: new Date(w.endMs).toISOString(),
        opensAt: new Date(w.opensMs).toISOString(),
        open: now >= w.opensMs,
        status: s.status,
      }))
    res.json({ sessions: out })
  } catch (err) { fail(res, err) }
}

// POST /sessions/:id/join  { mode?: 'listen' | 'visible' }
export async function join(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!/^[a-f0-9]{24}$/i.test(String(req.params.id))) return res.status(400).json({ error: 'That is not a class link', code: 'bad_id' })
    const session = await ClassSession.findById(req.params.id).select('tutorId studentId date scheduledStart').lean()
    if (!session) return res.status(404).json({ error: 'Class not found', code: 'not_found' })

    let who
    if (isStudentAccount(req)) {
      if (String(session.studentId) !== String(req.user.linkedStudentId)) return res.status(403).json({ error: 'This is not your class', code: 'not_yours' })
      who = { kind: 'student', user: req.user, via: 'portal' }
    } else if (req.user.linkedTutorId && String(session.tutorId) === String(req.user.linkedTutorId) && req.body?.mode !== 'listen') {
      who = { kind: 'tutor', user: req.user, via: 'portal' }
    } else if (req.body?.mode !== 'listen' && req.user.linkedTutorId && await isTesterFor(session, req.user.linkedTutorId)) {
      // The monthly test day's test tutor (D3): joins this class visibly to take the test.
      who = { kind: 'tester', user: req.user, via: 'portal' }
    } else if (canListen(req) && state.features.monitor) {
      // No waiting room and no say from the tutor: a hidden listener is never
      // shown to the tutor or the student (LiveKit hides them from the room).
      who = { kind: 'observer', user: req.user, via: 'portal', visible: req.body?.mode === 'visible' }
    } else if (isMonitor(req) && state.features.monitor) {
      return res.status(403).json({ error: 'You can see the board but not listen in to classes', code: 'no_listen' })
    } else {
      return res.status(403).json({ error: 'This is not your class', code: 'not_yours' })
    }
    const out = await joinSession(req.params.id, who)
    if (who.kind === 'observer') {
      await logActivity({ level: 'info', category: 'classroom', action: who.visible ? 'classroom_join' : 'classroom_listen_in', message: `${req.user.displayName || req.user.email} ${who.visible ? 'joined' : 'listened in to'} class ${req.params.id}`, req, meta: { sessionId: req.params.id } })
    }
    res.json(out)
  } catch (err) { fail(res, err, 'Could not open the classroom') }
}

// POST /sessions/:id/wall — a hidden, listen-only connection for the QC class
// wall. Not a listen-in: never seen, never counted as QC time (joinWall).
export async function wallJoin(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.features.monitor || !canListen(req)) return res.status(403).json({ error: 'You can not listen in to classes', code: 'no_listen' })
    res.json(await joinWall(req.params.id, req.user))
  } catch (err) { fail(res, err, 'Could not open the class') }
}

// ── Monitoring ─────────────────────────────────────────────────────────────

function presentOf(call) {
  return (call?.participants || [])
    .filter(p => p.intervals?.some(i => !i.leftAt))
    .map(p => ({ identity: p.identity, kind: p.kind, name: p.name, hidden: p.hidden, waiting: !p.admittedAt }))
}

function boardState(session, call, now) {
  if (session.status === 'missed') return 'missed'
  const present = presentOf(call)
  const tutorIn = present.some(p => p.kind === 'tutor')
  const studentIn = present.some(p => p.kind === 'student' && !p.waiting)
  const studentAtDoor = present.some(p => p.kind === 'student' && p.waiting)
  if (tutorIn && studentIn) return 'live'
  // In the waiting room with the tutor there: not a class until they're let in.
  if (tutorIn && studentAtDoor) return 'waiting_admit'
  if (tutorIn || studentIn || studentAtDoor) return 'waiting'
  if (call?.status === 'ended' || session.status === 'completed') return 'ended'
  const t = sessionTimes(session)
  if (t && now > t.startMs) return 'late'
  return 'upcoming'
}

function alertView(a) {
  const view = { id: String(a._id), kind: a.kind, at: a.at, score: a.score, durationSec: a.durationSec, resolvedAt: a.resolvedAt, ackAt: a.ackAt }
  // A phone number in class: the quote (numbers hidden), where and who.
  if (a.kind === 'contact_number') Object.assign(view, { note: a.note || '', source: a.source || '', who: a.who || '' })
  return view
}

// Phone-number warnings go to admins and QC only: a tutor reading their own
// class report or list never sees them.
const STAFF_ONLY_ALERTS = new Set(['contact_number'])

// Has this person said "Seen" to the alert? Alerts acknowledged before the
// per-person list existed count as seen by everyone, as they did then.
function ackedBy(alert, userId) {
  if (alert.acks?.length) return alert.acks.some(x => String(x.by) === String(userId))
  return Boolean(alert.ackAt)
}

// A listener counts as having looked at the class after this much time in it.
const SEEN_AFTER_MS = 30_000

/** Who from quality control has been in this class long enough to count, and since when. */
function seenOf(call) {
  const by = []
  let at = null
  for (const p of call?.participants || []) {
    if (p.kind !== 'observer' || msPresent(p.intervals || []) < SEEN_AFTER_MS) continue
    by.push(p.name || 'Observer')
    const first = Math.min(...p.intervals.map(i => new Date(i.joinedAt).getTime())) + SEEN_AFTER_MS
    if (at == null || first < at) at = first
  }
  return by.length ? { at: new Date(at).toISOString(), by } : null
}

// A tutor whose connection drops for a moment is not "gone": the board waits
// this long before counting the student as waiting for them.
const TUTOR_GONE_GRACE_MS = 60_000

/**
 * The student is in (waiting room included) and the tutor is not: since when
 * the student has been left waiting — from their arrival, or from the tutor's
 * last leaving if that was later. `tutorLeft` says the tutor had been in.
 * Null when nobody is waiting.
 */
function studentWaiting(call, now = Date.now()) {
  const people = call?.participants || []
  const open = (p) => (p.intervals || []).filter(i => !i.leftAt)
  const tutors = people.filter(p => p.kind === 'tutor')
  if (tutors.some(p => open(p).length)) return null
  const since = people.filter(p => p.kind === 'student').flatMap(p => open(p).map(i => new Date(i.joinedAt).getTime()))
  if (!since.length) return null
  const tutorLeft = Math.max(0, ...tutors.flatMap(p => (p.intervals || []).map(i => (i.leftAt ? new Date(i.leftAt).getTime() : 0))))
  if (tutorLeft && now - tutorLeft < TUTOR_GONE_GRACE_MS) return null
  const from = Math.max(Math.min(...since), tutorLeft)
  return { since: new Date(from).toISOString(), tutorLeft: tutorLeft > 0 && tutorLeft >= Math.min(...since) }
}

// GET /live — every classroom class of the shift in progress, with what's happening.
export async function getLive(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.features.monitor) return res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    const s = state.settings
    const shift = currentShiftDate()
    const from = new Date(`${shift}T00:00:00Z`)
    const to = new Date(from.getTime() + 2 * 86400_000)
    const q = { date: { $gte: from, $lt: to } }
    if (meetBackupOn(s)) {
      // Classes are on Meet: the board only shows classes that already have a
      // classroom call this shift (held before the switch, or still emptying out).
      const held = await ClassCall.find({ scheduledAt: { $gte: new Date(from.getTime() - 86400_000) } }).select('sessionId').lean()
      q._id = { $in: held.map(c => c.sessionId) }
    } else if (s.rollout !== 'all') q.tutorId = { $in: s.pilotTutorIds || [] }
    const sessions = await ClassSession.find(q)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId qcUserIds')
      .populate('slotId', 'track')
      .lean()
    // Polled every 20 s by every Live Classroom tab: leave out what the board
    // never shows (chat, device reports, summary, points, recordings).
    const calls = await ClassCall.find({ sessionId: { $in: sessions.map(x => x._id) } })
      .select('-chat -deviceLog -summary -points -recordings -whispers').lean()
    const me = String(req.user._id)
    const byId = new Map(calls.map(c => [String(c.sessionId), c]))
    const now = Date.now()
    const rows = sessions.map(session => {
      const call = byId.get(String(session._id)) || null
      const t = sessionTimes(session)
      const waitingFor = studentWaiting(call, now)
      return {
        sessionId: String(session._id),
        callId: call ? String(call._id) : null,
        state: boardState(session, call, now),
        sessionStatus: session.status,
        attendance: session.attendance || '',
        student: { id: String(session.studentId?._id || ''), name: session.studentId?.name || '', rollNo: session.studentId?.rollNo || '' },
        // `code` is the tutor number the office knows them by (T18), not the employee id.
        tutor: { id: String(session.tutorId?._id || ''), name: session.tutorId?.name || '', code: session.tutorId?.tutorId || '' },
        track: session.slotId?.track || '',
        startsAt: t ? new Date(t.startMs).toISOString() : null,
        endsAt: t ? new Date(t.endMs).toISOString() : null,
        present: presentOf(call),
        alerts: (call?.alerts || []).filter(a => !ackedBy(a, me)).slice(-5).map(alertView),
        // The tutor is quiet right now (stays until the AI hears them again).
        silent: Boolean(call?.alerts?.some(a => a.kind === 'teacher_silent' && !a.resolvedAt)),
        assignedToMe: (session.tutorId?.qcUserIds || []).some(id => String(id) === me),
        seen: seenOf(call),
        studentWaitingSince: waitingFor?.since || null,
        // The tutor had been in and left (rather than never coming).
        tutorLeft: Boolean(waitingFor?.tutorLeft),
        tutorOutcome: call?.attendance?.tutorOutcome || '',
        talk: call?.features?.talk_time ? call.talk : null,
        transcriptLines: call?.transcriptLines || 0,
        aiActive: Boolean(call?.aiSeenAt && now - new Date(call.aiSeenAt).getTime() < 2 * 60_000),
        studentFirstJoinedAt: call?.studentFirstJoinedAt || null,
        tutorFirstJoinedAt: call?.tutorFirstJoinedAt || null,
      }
    })
    // Live first, then waiting/late, then upcoming by time, then the finished.
    const order = { live: 0, waiting_admit: 1, waiting: 1, late: 2, upcoming: 3, ended: 4, missed: 5 }
    rows.sort((a, b) => (order[a.state] - order[b.state]) || String(a.startsAt).localeCompare(String(b.startsAt)))
    const counts = rows.reduce((m, r) => { m[r.state] = (m[r.state] || 0) + 1; return m }, {})
    res.json({
      shift, rows, counts, features: state.features, now: new Date().toISOString(), meetBackup: meetBackupOn(s),
      monitor: { sirenAfterMinutes: s.monitor?.sirenAfterMinutes ?? 0 },
    })
  } catch (err) { fail(res, err) }
}

// GET /calls — past calls. Monitors see all; a tutor sees their own when allowed.
export async function listCalls(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    const q = {}
    const monitorView = isMonitor(req) && state.features.monitor
    if (!monitorView) {
      if (!req.user.linkedTutorId || !state.settings.transcript?.tutorsSeeOwn || isStudentAccount(req)) {
        return res.status(403).json({ error: 'You cannot see class reports' })
      }
      q.tutorId = req.user.linkedTutorId
    }
    if (req.query.tutorId && /^[a-f0-9]{24}$/i.test(req.query.tutorId)) q.tutorId = q.tutorId || req.query.tutorId
    if (req.query.studentId && /^[a-f0-9]{24}$/i.test(req.query.studentId)) q.studentId = req.query.studentId
    if (req.query.alert && (monitorView || !STAFF_ONLY_ALERTS.has(String(req.query.alert)))) q['alerts.kind'] = String(req.query.alert)
    const range = {}
    if (req.query.from) range.$gte = new Date(req.query.from)
    if (req.query.to) range.$lte = new Date(req.query.to)
    if (Object.keys(range).length) q.scheduledAt = range
    const page = Math.max(1, parseInt(req.query.page) || 1)
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25))
    const [total, calls] = await Promise.all([
      ClassCall.countDocuments(q),
      ClassCall.find(q).sort({ scheduledAt: -1 }).skip((page - 1) * limit).limit(limit)
        .populate('studentId', 'name rollNo').populate('tutorId', 'name')
        .select('-chat').lean(),
    ])
    const items = calls.map(c => ({
      id: String(c._id),
      sessionId: String(c.sessionId),
      status: c.status,
      scheduledAt: c.scheduledAt,
      scheduledEndAt: c.scheduledEndAt,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      student: { id: String(c.studentId?._id || ''), name: c.studentId?.name || '', rollNo: c.studentId?.rollNo || '' },
      tutor: { id: String(c.tutorId?._id || ''), name: c.tutorId?.name || '' },
      outcome: c.attendance?.outcome || '',
      studentMinutes: c.attendance?.studentMinutes ?? null,
      tutorMinutes: c.attendance?.tutorMinutes ?? null,
      alerts: (c.alerts || []).filter(a => monitorView || !STAFF_ONLY_ALERTS.has(a.kind)).map(a => a.kind),
      transcriptLines: c.transcriptLines || 0,
      summary: c.summary?.status || '',
      talk: c.features?.talk_time ? c.talk : null,
    }))
    res.json({ items, total, page, pages: Math.ceil(total / limit) })
  } catch (err) { fail(res, err) }
}

async function loadReportCall(req, res, state) {
  const call = await ClassCall.findById(req.params.id).populate('studentId', 'name rollNo').populate('tutorId', 'name')
  if (!call) { res.status(404).json({ error: 'Class not found' }); return null }
  const monitor = isMonitor(req) && state.features.monitor
  const ownTutor = req.user.linkedTutorId && String(call.tutorId?._id) === String(req.user.linkedTutorId) && state.settings.transcript?.tutorsSeeOwn && !isStudentAccount(req)
  if (!monitor && !ownTutor) { res.status(403).json({ error: 'You cannot see this class report' }); return null }
  return { call, monitor }
}

// GET /calls/:id — the class report.
export async function getCall(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    const found = await loadReportCall(req, res, state); if (!found) return
    const { call, monitor } = found
    const session = await ClassSession.findById(call.sessionId).select('status attendance date scheduledStart scheduledEnd notes actualStudentJoinTime tutorStartedAt computedDuration').populate('slotId', 'track').lean()
    const f = call.features || {}
    const transcript = f.transcript
      ? await ClassTranscriptLine.find({ callId: call._id }).sort({ at: 1 }).limit(3000).select('identity kind name text at durationMs lang').lean()
      : null
    res.json({
      id: String(call._id),
      sessionId: String(call.sessionId),
      status: call.status,
      scheduledAt: call.scheduledAt,
      scheduledEndAt: call.scheduledEndAt,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      student: { id: String(call.studentId?._id || ''), name: call.studentId?.name || '', rollNo: call.studentId?.rollNo || '' },
      tutor: { id: String(call.tutorId?._id || ''), name: call.tutorId?.name || '' },
      session: session ? { status: session.status, attendance: session.attendance || '', track: session.slotId?.track || '', notes: session.notes || '', computedDuration: session.computedDuration ?? null } : null,
      features: { attendance: !!f.attendance, transcript: !!f.transcript, summary: !!f.summary, talk_time: !!f.talk_time, cry_alert: !!f.cry_alert, silence_alert: !!f.silence_alert, recording: !!f.ai?.record },
      // The recording's parts (never a link: Play asks /recordings/:callId/:partId/url).
      // Only listeners (classroom.listen) hear class recordings.
      recordings: f.ai?.record && req.userPermissions?.has('classroom.listen') ? recordingsView(call) : null,
      // The tutor's own report never shows a supervisor's unseen listening —
      // per visit, since one listener may be hidden one time and visible the next.
      participants: call.participants
        .map(p => {
          const hiddenVisit = (i) => (i.hidden ?? p.hidden) === true
          const intervals = monitor || p.kind !== 'observer' ? p.intervals : p.intervals.filter(i => !hiddenVisit(i))
          return { p, intervals }
        })
        .filter(({ p, intervals }) => monitor || p.kind !== 'observer' || intervals.length)
        .map(({ p, intervals }) => ({ identity: p.identity, kind: p.kind, name: p.name, via: p.via, hidden: monitor ? p.hidden : false, admittedAt: p.admittedAt, intervals })),
      attendance: call.attendance,
      alerts: call.alerts.filter(a => monitor || !STAFF_ONLY_ALERTS.has(a.kind)).map(alertView),
      talk: f.talk_time ? call.talk : null,
      summary: f.summary ? call.summary : null,
      transcript: transcript ? transcript.map(l => ({ ...l, _id: undefined, id: String(l._id) })) : null,
      chat: call.chat || [],
      // What each browser said about its devices and connection, oldest first.
      // A tutor's report leaves out the supervisors', like their listening.
      devices: (call.deviceLog || [])
        .filter(d => monitor || d.kind !== 'observer')
        .map(d => ({ identity: d.identity, kind: d.kind, at: d.at, event: d.event, detail: d.detail || '', device: d.device || '' })),
      canManage: monitor,
    })
  } catch (err) { fail(res, err) }
}

// POST /calls/:id/summary — write the summary again.
export async function regenerateSummary(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.features.summary) return res.status(404).json({ error: 'Not found', code: 'feature_off' })
    const call = await ClassCall.findById(req.params.id).select('features').lean()
    if (!call) return res.status(404).json({ error: 'Class not found' })
    if (!call.features?.summary) return res.status(409).json({ error: 'Summaries were not on for this class' })
    const summary = await generateSummary(req.params.id)
    res.json({ summary })
  } catch (err) { fail(res, err) }
}

// POST /calls/:id/alerts/:alertId/ack
export async function ackAlert(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!/^[a-f0-9]{24}$/i.test(req.params.id) || !/^[a-f0-9]{24}$/i.test(req.params.alertId)) return res.status(404).json({ error: 'Alert not found' })
    const now = new Date()
    const found = await ClassCall.findOne({ _id: req.params.id, 'alerts._id': req.params.alertId }).select('alerts.$').lean()
    if (!found) return res.status(404).json({ error: 'Alert not found' })
    const a = found.alerts[0]
    // Each monitor's own "Seen"; the first one also fills the old single fields.
    const set = a.ackAt ? {} : { 'alerts.$.ackAt': now, 'alerts.$.ackBy': req.user._id }
    if (a.ackAt && !a.acks?.length && a.ackBy) {
      // Older alert acknowledged before the list existed: start the list with that person.
      await ClassCall.updateOne({ _id: req.params.id, 'alerts._id': req.params.alertId }, { $push: { 'alerts.$.acks': { by: a.ackBy, at: a.ackAt } } })
    }
    await ClassCall.updateOne(
      { _id: req.params.id, alerts: { $elemMatch: { _id: req.params.alertId, 'acks.by': { $ne: req.user._id } } } },
      { ...(Object.keys(set).length ? { $set: set } : {}), $push: { 'alerts.$.acks': { by: req.user._id, at: now } } },
    )
    const call = await ClassCall.findById(req.params.id).select('sessionId status').lean()
    if (call) pingMonitors(call)
    res.json({ ok: true })
  } catch (err) { fail(res, err) }
}

// POST /calls/:id/end — a monitor closes a class for everyone.
export async function endCall(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    const call = await ClassCall.findById(req.params.id)
    if (!call) return res.status(404).json({ error: 'Class not found' })
    await livekit.closeRoom(call.roomName)
    await finishCall(call._id, { by: req.user._id })
    await logActivity({ level: 'warning', category: 'classroom', action: 'classroom_ended', message: `Class ${call.sessionId} ended by ${req.user.displayName || req.user.email}`, req, meta: { callId: call._id } })
    res.json({ ok: true })
  } catch (err) { fail(res, err) }
}

// ── Settings ───────────────────────────────────────────────────────────────

function settingsView(s) {
  const o = s.toObject ? s.toObject() : s
  return {
    enabled: o.enabled,
    rollout: o.rollout,
    pilotTutorIds: (o.pilotTutorIds || []).map(String),
    joinEarlyMinutes: o.joinEarlyMinutes,
    closeAfterMinutes: o.closeAfterMinutes,
    lobby: o.lobby,
    videoQuality: o.videoQuality,
    chat: o.chat,
    attendance: o.attendance,
    silenceAlert: o.silenceAlert,
    cryAlert: o.cryAlert,
    talkTime: o.talkTime,
    transcript: o.transcript,
    summary: o.summary,
    monitor: { idleMinutes: o.monitor?.idleMinutes ?? 5, sirenAfterMinutes: o.monitor?.sirenAfterMinutes ?? 0 },
    whisper: { enabled: o.whisper?.enabled !== false },
    recording: { enabled: Boolean(o.recording?.enabled), retentionDays: o.recording?.retentionDays ?? 30, storageReady: recordingStore().configured() },
    updatedAt: o.updatedAt,
  }
}

// GET /settings
export async function getSettings(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    const tutors = await TutorProfile.find({ _id: { $in: state.settings.pilotTutorIds || [] } }).select('name tutorId').lean()
    res.json({
      settings: settingsView(state.settings),
      catalog: entitledCatalog(),
      features: state.features,
      pilotTutors: tutors.map(t => ({ id: String(t._id), name: t.name, tutorId: t.tutorId || '' })),
      server: { configured: livekitConfigured(), aiConfigured: Boolean(aiSecret()) },
      presets: Object.fromEntries(Object.entries(VIDEO_PRESETS).map(([k, v]) => [k, { label: v.label, height: v.height }])),
    })
  } catch (err) { fail(res, err) }
}

const int = (v, min, max) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined
}

// PUT /settings — only fields the server knows; unpaid features' switches are ignored.
export async function updateSettings(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    const b = req.body || {}
    const s = await ClassroomSettings.getSettings()
    const ent = entitledFeatures()
    if (typeof b.enabled === 'boolean') s.enabled = b.enabled
    if (['pilot', 'all'].includes(b.rollout)) s.rollout = b.rollout
    if (Array.isArray(b.pilotTutorIds)) {
      const ids = b.pilotTutorIds.filter(id => /^[a-f0-9]{24}$/i.test(String(id)))
      const found = await TutorProfile.find({ _id: { $in: ids } }).select('_id').lean()
      s.pilotTutorIds = found.map(t => t._id)
    }
    if (b.joinEarlyMinutes != null) s.joinEarlyMinutes = int(b.joinEarlyMinutes, 0, 60) ?? s.joinEarlyMinutes
    if (b.closeAfterMinutes != null) s.closeAfterMinutes = int(b.closeAfterMinutes, 0, 120) ?? s.closeAfterMinutes
    if (['links', 'everyone', 'off'].includes(b.lobby)) s.lobby = b.lobby
    if (['saver', 'standard', 'hd'].includes(b.videoQuality)) s.videoQuality = b.videoQuality
    if (typeof b.chat?.enabled === 'boolean') s.chat.enabled = b.chat.enabled
    if (ent.has('attendance') && b.attendance) {
      if (typeof b.attendance.enabled === 'boolean') s.attendance.enabled = b.attendance.enabled
      const late = int(b.attendance.lateAfterMinutes, 1, 30)
      const missed = int(b.attendance.missedAfterMinutes, 3, 60)
      const tl = int(b.attendance.tutorLateMinutes, 1, 30)
      if (late != null) s.attendance.lateAfterMinutes = late
      if (missed != null) s.attendance.missedAfterMinutes = missed
      if (tl != null) s.attendance.tutorLateMinutes = tl
      if (s.attendance.missedAfterMinutes <= s.attendance.lateAfterMinutes) {
        return res.status(400).json({ error: 'A class must be marked late before it is marked missed — make "missed" later than "late".' })
      }
    }
    if (ent.has('silence_alert') && b.silenceAlert) {
      if (typeof b.silenceAlert.enabled === 'boolean') s.silenceAlert.enabled = b.silenceAlert.enabled
      const m = int(b.silenceAlert.minutes, 1, 20); if (m != null) s.silenceAlert.minutes = m
      if (typeof b.silenceAlert.nudgeTutor === 'boolean') s.silenceAlert.nudgeTutor = b.silenceAlert.nudgeTutor
    }
    if (ent.has('cry_alert') && b.cryAlert) {
      if (typeof b.cryAlert.enabled === 'boolean') s.cryAlert.enabled = b.cryAlert.enabled
      if (['low', 'medium', 'high'].includes(b.cryAlert.sensitivity)) s.cryAlert.sensitivity = b.cryAlert.sensitivity
    }
    if (ent.has('talk_time') && typeof b.talkTime?.enabled === 'boolean') s.talkTime.enabled = b.talkTime.enabled
    if (ent.has('transcript') && b.transcript) {
      if (typeof b.transcript.enabled === 'boolean') s.transcript.enabled = b.transcript.enabled
      if (typeof b.transcript.liveCaptions === 'boolean') s.transcript.liveCaptions = b.transcript.liveCaptions
      if (typeof b.transcript.tutorsSeeOwn === 'boolean') s.transcript.tutorsSeeOwn = b.transcript.tutorsSeeOwn
    }
    if (ent.has('summary') && typeof b.summary?.enabled === 'boolean') s.summary.enabled = b.summary.enabled
    if (ent.has('whisper') && typeof b.whisper?.enabled === 'boolean') s.whisper.enabled = b.whisper.enabled
    let retentionCut = null
    if (ent.has('recording') && b.recording) {
      if (!s.recording) s.recording = {}
      if (b.recording.enabled === true && !recordingStore().configured()) {
        return res.status(400).json({ error: 'Recording storage is not set up on the server yet. Ask your developer.', code: 'no_storage' })
      }
      if (typeof b.recording.enabled === 'boolean') s.recording.enabled = b.recording.enabled
      const days = int(b.recording.retentionDays, 1, 30)
      if (days != null) {
        if (days < (s.recording.retentionDays ?? 30)) retentionCut = days
        s.recording.retentionDays = days
      }
    }
    if (ent.has('monitor') && b.monitor) {
      const idle = int(b.monitor.idleMinutes, 1, 30); if (idle != null) s.monitor.idleMinutes = idle
      const siren = int(b.monitor.sirenAfterMinutes, 0, 30); if (siren != null) s.monitor.sirenAfterMinutes = siren
    }
    s.updatedBy = req.user._id
    await s.save()
    // A shorter keep time applies to recordings already kept, too.
    if (retentionCut) await applyRetention(retentionCut)
    await logActivity({ level: 'info', category: 'classroom', action: 'classroom_settings', message: `Classroom settings changed by ${req.user.displayName || req.user.email}`, req })
    req.params = {}
    return getSettings(req, res)
  } catch (err) { fail(res, err) }
}

// GET /students/:id/calls — a student's recent classroom calls (for the student page).
export async function studentCalls(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!(isMonitor(req) && state.features.monitor)) return res.status(403).json({ error: 'Not allowed' })
    const student = await Student.findById(req.params.id).select('_id').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })
    req.query.studentId = req.params.id
    return listCalls(req, res)
  } catch (err) { fail(res, err) }
}

// ── Quality control ────────────────────────────────────────────────────────

const DAY_MS = 86_400_000
const PKT_MS = 5 * 3_600_000
const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null)

// GET /qc-activity?from=YYYY-MM-DD&to=YYYY-MM-DD — per listener: minutes in
// classes (hidden / visible), classes, idle sign-outs and alerts they saw.
// Dates are Pakistan days; at most 92 of them; the last 7 by default.
export async function qcActivity(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.features.monitor) return res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    const today = new Date(Date.now() + PKT_MS).toISOString().slice(0, 10)
    const to = isoDay(req.query.to) || today
    let from = isoDay(req.query.from) || new Date(Date.parse(to) - 6 * DAY_MS).toISOString().slice(0, 10)
    if (from > to) from = to
    if (Date.parse(to) - Date.parse(from) > 91 * DAY_MS) from = new Date(Date.parse(to) - 91 * DAY_MS).toISOString().slice(0, 10)
    const start = new Date(Date.parse(`${from}T00:00:00Z`) - PKT_MS)
    const end = new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS - PKT_MS)

    const calls = await ClassCall.find({
      scheduledAt: { $gte: start, $lt: end },
      $or: [{ 'participants.kind': 'observer' }, { 'alerts.acks.0': { $exists: true } }, { 'points.0': { $exists: true } }],
    }).select('participants alerts points').lean()

    const rows = new Map()
    const rowFor = (id) => {
      const k = String(id)
      if (!rows.has(k)) rows.set(k, { userId: k, minutes: 0, hiddenMinutes: 0, visibleMinutes: 0, classes: new Set(), visits: 0, idleSignOuts: 0, alertsSeen: 0, mistakesPointed: 0, lastAt: null })
      return rows.get(k)
    }
    for (const call of calls) {
      for (const p of call.participants || []) {
        if (p.kind !== 'observer' || !p.userId || !p.intervals?.length) continue
        const r = rowFor(p.userId)
        const mins = minutesPresent(p.intervals)
        r.minutes += mins
        // Hidden or visible per visit (older calls: the participant's last way in).
        const hiddenMins = minutesPresent(p.intervals.filter(i => (i.hidden ?? p.hidden) === true))
        r.hiddenMinutes += hiddenMins
        r.visibleMinutes += Math.max(0, mins - hiddenMins)
        r.classes.add(String(call._id))
        r.visits += p.intervals.length
        r.idleSignOuts += p.intervals.filter(i => i.leftReason === 'idle').length
        const last = Math.max(...p.intervals.map(i => new Date(i.leftAt || i.joinedAt).getTime()))
        if (!r.lastAt || last > r.lastAt) r.lastAt = last
      }
      for (const a of call.alerts || []) for (const ack of a.acks || []) if (ack.by) rowFor(ack.by).alertsSeen++
      for (const pt of call.points || []) if (pt.userId) rowFor(pt.userId).mistakesPointed++
    }

    // Everyone who can listen in is listed, so a quiet week shows as zero.
    const listeners = await usersWithPermission('classroom.listen')
    for (const u of listeners) rowFor(u._id)
    const users = await User.find({ _id: { $in: [...rows.keys()] } }).select('displayName email').lean()
    const names = new Map(users.map(u => [String(u._id), u.displayName || u.email || 'User']))
    const out = [...rows.values()]
      .filter(r => names.has(r.userId))
      .map(r => ({
        ...r, name: names.get(r.userId), classes: r.classes.size,
        lastAt: r.lastAt ? new Date(r.lastAt).toISOString() : null,
      }))
      .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name))
    res.json({ from, to, rows: out })
  } catch (err) { fail(res, err) }
}

// GET /qc-members — people who watch classes, for "QC members" on a tutor.
export async function qcMembers(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!state.features.monitor) return res.status(404).json({ error: 'Not found', code: 'classroom_off' })
    if (!(req.userPermissions?.has('tutor.update') || isManager(req))) return res.status(403).json({ error: 'Not allowed' })
    const users = await usersWithPermission('classroom.monitor')
    res.json(users.map(u => ({ id: String(u._id), name: u.displayName || 'User' })).sort((a, b) => a.name.localeCompare(b.name)))
  } catch (err) { fail(res, err) }
}

// ── Recordings (Dec 2026) ──────────────────────────────────────────────────
// Listeners only (classroom.listen). Links are signed per Play, never stored.

// GET /recordings?from&to&q&tutorId&page
export async function listRecordings(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!entitledFeatures().has('recording')) return res.status(404).json({ error: 'Not found' })
    const { from, to, q, tutorId, page } = req.query
    res.json(await listRecordingRows({ from, to, q, tutorId, page }))
  } catch (err) { fail(res, err) }
}

// GET /recordings/:callId/:partId/url
export async function getRecordingUrl(req, res) {
  try {
    const state = await requireOn(res); if (!state) return
    if (!entitledFeatures().has('recording')) return res.status(404).json({ error: 'Not found' })
    res.json(await recordingUrl(req.params.callId, req.params.partId))
  } catch (err) { fail(res, err) }
}
