import {
  CoverError, COVER_REASONS, coverOptions, assignCover, acknowledgeCover, myPendingCovers, coverDay, coverLog,
} from '../services/classCover.js'

/*
 * Cover classes: give ONE class to another tutor, the tutor's OK, and the log.
 * Rules live in services/classCover.js. Routes: routes/portalScheduleRoutes.js.
 */

function fail(res, err, what) {
  if (err instanceof CoverError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra })
  console.error(`${what} error:`, err)
  res.status(500).json({ error: 'Server error' })
}

// GET /cover/reasons
export function getCoverReasons(req, res) {
  res.json({ reasons: Object.entries(COVER_REASONS).map(([key, label]) => ({ key, label })) })
}

// GET /cover/day?date=YYYY-MM-DD — one shift's classes with their cover state.
export async function getCoverDay(req, res) {
  try { res.json(await coverDay(req.query.date)) } catch (err) { fail(res, err, 'Cover day') }
}

// GET /cover/log?dateFrom=&dateTo=&tutorId=&ack=pending|done&page=&limit=
export async function getCoverLog(req, res) {
  try { res.json(await coverLog(req.query)) } catch (err) { fail(res, err, 'Cover log') }
}

// GET /cover/mine — the caller's cover classes still waiting for their OK (the pop-up).
export async function getMyPendingCovers(req, res) {
  try { res.json({ sessions: await myPendingCovers(req.user) }) } catch (err) { fail(res, err, 'My covers') }
}

// GET /sessions/:id/cover-options
export async function getCoverOptions(req, res) {
  try { res.json(await coverOptions(req.params.id)) } catch (err) { fail(res, err, 'Cover options') }
}

// POST /sessions/:id/cover { tutorId, reason, note, force }
export async function postCover(req, res) {
  try {
    const { tutorId, reason, note, force } = req.body || {}
    res.json(await assignCover({ sessionId: req.params.id, toTutorId: tutorId, reason, note, force: force === true, user: req.user, req }))
  } catch (err) { fail(res, err, 'Assign cover') }
}

// POST /sessions/:id/cover/acknowledge — the cover tutor's "OK, I'll take this class".
export async function postCoverAck(req, res) {
  try { res.json(await acknowledgeCover({ sessionId: req.params.id, user: req.user, req })) } catch (err) { fail(res, err, 'Acknowledge cover') }
}
