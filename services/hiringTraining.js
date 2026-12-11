/*
 * The Hiring board's Training stage = English Coach training.
 *
 * What training asks of a candidate is CoachSettings.hiringTraining, edited on
 * the Hiring page (hiring.manage): finish the first `levelsRequired` English
 * Coach levels (capped at the levels the Levels tab defines; 0 = none) and,
 * when `test` is set, pass that test. The test is given to the candidate as a
 * CoachAssignment linked to the card (`applicationId`) when the card is in
 * Training and has a login (ensureTrainingTest — idempotent, and kept in step
 * with the setting while it is still to pass). Any other test assigned to the
 * candidate on the Assigned tests tab counts too.
 *
 * Progress is worked out from the calls when read (trainingStatus, batched for
 * a whole board), never stored. Moving a card past Training (to Test,
 * Documents or Hire) while it is incomplete is refused unless forced
 * (controllers/portalHiringController.js). When a marked call completes a
 * candidate's training, every hiring manager is told once (checkTrainingDone,
 * from services/coachProgress.js#onSessionScored; the card's
 * `trainingDoneAt` makes it once).
 */
import TutorApplication from '../models/TutorApplication.js'
import CoachAssignment from '../models/CoachAssignment.js'
import CoachSettings from '../models/CoachSettings.js'
import Role from '../models/Role.js'
import User from '../models/User.js'
import { levelProgress } from './coachProgress.js'
import { createNotification } from '../controllers/portalNotificationController.js'

/** The open stages in order; Training is where English training happens. */
export const OPEN_STAGES = ['applied', 'review', 'interview', 'training', 'test', 'documents']
const TRAINING_AT = OPEN_STAGES.indexOf('training')

/**
 * Does moving a card from `from` to `to` take it past Training? (A forward
 * move from Training or an earlier stage to Test, Documents or Hired.
 * Back, rejected and reopening a rejected card never are.)
 */
export function passesTraining(from, to) {
  const f = OPEN_STAGES.indexOf(from)
  const t = to === 'hired' ? OPEN_STAGES.length : OPEN_STAGES.indexOf(to)
  return f >= 0 && f <= TRAINING_AT && t > TRAINING_AT
}

/** What training asks for now: { levelsRequired (capped), levelsDefined, test|null }. */
export function trainingRule(settings) {
  const ht = settings?.hiringTraining || {}
  const levelsDefined = (settings?.levels || []).length
  const wanted = Number.isInteger(ht.levelsRequired) ? ht.levelsRequired : 1
  const t = ht.test?.scenarioKey ? ht.test : null
  return {
    levelsRequired: Math.max(0, Math.min(wanted, levelsDefined)),
    levelsDefined,
    test: t ? {
      scenarioKey: t.scenarioKey,
      scenarioTitle: t.scenarioTitle || '',
      difficulty: t.difficulty,
      durationMin: t.durationMin ?? null,
      passScore: t.passScore ?? 0,
    } : null,
  }
}

/** Active users whose roles hold this permission. */
export async function holdersOf(permission) {
  const roles = await Role.find({ permissions: permission }).select('_id').lean()
  if (!roles.length) return []
  return User.find({ status: 'active', roles: { $in: roles.map(r => r._id) } }).select('_id').lean()
}

/**
 * The card is in Training with a login: make sure the training test (if one
 * is set) is given to them. Idempotent; a pending one follows the setting, a
 * passed one is history and is left alone; with no test set, a pending one
 * is taken back.
 */
export async function ensureTrainingTest(app, { settings, by } = {}) {
  if (!app?.candidateUserId || app.stage !== 'training') return null
  const s = settings || await CoachSettings.getSettings()
  const { test } = trainingRule(s)
  const key = { applicationId: app._id, userId: app.candidateUserId }
  if (!test) {
    await CoachAssignment.deleteMany({ ...key, status: 'pending' })
    return null
  }
  const fields = {
    scenarioKey: test.scenarioKey,
    scenarioTitle: test.scenarioTitle,
    difficulty: test.difficulty,
    passScore: test.passScore || 0,
  }
  const existing = await CoachAssignment.findOne(key)
  if (existing) {
    if (existing.status === 'pending') {
      existing.set(fields)
      if (test.durationMin) existing.durationMin = test.durationMin
      else existing.durationMin = undefined
      if (existing.isModified()) await existing.save()
    }
    return existing
  }
  try {
    return await CoachAssignment.create({
      ...key, ...fields,
      ...(test.durationMin && { durationMin: test.durationMin }),
      note: 'Part of your training for the teaching job.',
      ...(by && { assignedBy: by._id, assignedByName: by.displayName || by.email || '' }),
    })
  } catch (err) {
    if (err?.code === 11000) return CoachAssignment.findOne(key) // made at the same moment
    throw err
  }
}

/** The setting changed: bring every card in Training up to date. */
export async function syncTrainingTests(settings, by) {
  const apps = await TutorApplication.find({ stage: 'training', candidateUserId: { $exists: true } }).select('stage candidateUserId').lean()
  for (const app of apps) await ensureTrainingTest(app, { settings, by })
  return apps.length
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Training progress for many cards in two queries. Returns Map(appId → {
 *   hasLogin, levelsRequired, levelsDone, currentLevel, levelsDefined,
 *   assignments: [{ id, title, difficulty, status, passScore, bestScore,
 *                   attempts, sessionId, training }],
 *   complete, missing: [sentences], label (the short badge)
 * }).
 */
export async function trainingStatus(apps, settings) {
  const s = settings || await CoachSettings.getSettings()
  const rule = trainingRule(s)
  const users = [...new Set(apps.filter(a => a.candidateUserId).map(a => String(a.candidateUserId)))]
  const [progress, assigned] = await Promise.all([
    users.length && rule.levelsDefined ? levelProgress(users, s.levels) : new Map(),
    users.length
      ? CoachAssignment.find({ userId: { $in: users } }).sort({ createdAt: 1 })
        .select('userId applicationId scenarioTitle difficulty status passScore bestScore attempts sessionId lastSessionId').lean()
      : [],
  ])
  const out = new Map()
  for (const a of apps) {
    const uid = a.candidateUserId ? String(a.candidateUserId) : null
    const p = uid ? progress.get(uid) : null
    const levelsDone = p?.completed ?? 0
    const mine = uid ? assigned.filter(x => String(x.userId) === uid) : []
    const assignments = mine.map(x => ({
      id: x._id,
      title: x.scenarioTitle || 'English test',
      difficulty: x.difficulty,
      status: x.status,
      passScore: x.passScore || 0,
      bestScore: x.bestScore ?? null,
      attempts: x.attempts || 0,
      sessionId: x.sessionId || x.lastSessionId || null,
      training: Boolean(x.applicationId && String(x.applicationId) === String(a._id)),
    }))
    const trainingTestGiven = assignments.some(x => x.training)
    const asksSomething = rule.levelsRequired > 0 || Boolean(rule.test) || assignments.length > 0

    const missing = []
    if (!uid && asksSomething) missing.push('They don’t have an English training login yet.')
    if (rule.levelsRequired > levelsDone) {
      missing.push(rule.levelsRequired === 1
        ? 'Pass English Level 1 on the English Coach.'
        : `Pass English Levels 1 to ${rule.levelsRequired} on the English Coach (${levelsDone} done so far).`)
    }
    for (const x of assignments) {
      if (x.status === 'pending') missing.push(`Pass the English test "${x.title}"${x.passScore ? ` with ${x.passScore} or more` : ''}${x.bestScore != null ? ` (best so far ${x.bestScore})` : ''}.`)
    }
    if (rule.test && !trainingTestGiven) {
      missing.push(`Pass the English test "${rule.test.scenarioTitle || 'set for training'}"${rule.test.passScore ? ` with ${rule.test.passScore} or more` : ''}.`)
    }
    const complete = missing.length === 0

    // The short line on the board card
    const testsTotal = assignments.length + (rule.test && !trainingTestGiven ? 1 : 0)
    const testsPassed = assignments.filter(x => x.status === 'completed').length
    const parts = []
    if (!uid && asksSomething) parts.push('No login yet')
    else {
      if (rule.levelsRequired) parts.push(`${Math.min(levelsDone, rule.levelsRequired)} of ${plural(rule.levelsRequired, 'level')} done`)
      if (testsTotal) parts.push(`${testsPassed} of ${plural(testsTotal, 'test')} passed`)
    }
    const label = complete ? (asksSomething ? 'Training done' : 'Nothing to do') : parts.join(' · ')

    out.set(String(a._id), {
      hasLogin: Boolean(uid),
      levelsRequired: rule.levelsRequired,
      levelsDefined: rule.levelsDefined,
      levelsDone,
      currentLevel: p ? p.current : (rule.levelsDefined ? 1 : null),
      assignments,
      complete,
      missing,
      label,
      doneAt: a.trainingDoneAt || null,
    })
  }
  return out
}

/** One card's training status. */
export async function trainingOf(app, settings) {
  return (await trainingStatus([app], settings)).get(String(app._id))
}

/**
 * A candidate's call was just marked: if that finished the training on an open
 * card in Training, tell every hiring manager — once per card.
 */
export async function checkTrainingDone(userId) {
  try {
    const apps = await TutorApplication.find({ candidateUserId: userId, stage: 'training', trainingDoneAt: null })
      .select('name stage candidateUserId trainingDoneAt').lean()
    if (!apps.length) return 0
    const status = await trainingStatus(apps)
    let told = 0
    for (const app of apps) {
      if (!status.get(String(app._id))?.complete) continue
      const claimed = await TutorApplication.findOneAndUpdate(
        { _id: app._id, trainingDoneAt: null },
        { $set: { trainingDoneAt: new Date() } },
      )
      if (!claimed) continue
      for (const u of await holdersOf('hiring.manage')) {
        await createNotification({
          userId: u._id,
          type: 'hiring_training_done',
          title: `${app.name} finished their English training`,
          body: 'They are ready for the Test stage on the Hiring board.',
          payload: { applicationId: String(app._id) },
        })
      }
      told++
    }
    return told
  } catch (err) {
    console.error('[hiring] training check', err.message)
    return 0
  }
}
