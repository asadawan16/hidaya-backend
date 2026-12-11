import mongoose from 'mongoose'
import { isStudentAccount, rejectForeignStudent } from '../middleware/studentScope.js'
import LessonEntry from '../models/LessonEntry.js'
import ClassSession from '../models/ClassSession.js'
import LessonSettings from '../models/LessonSettings.js'
import { previewAutoMissed } from '../services/autoMissed.js'
import { studentSummary, parseRange, quranForecast, subjectForecasts } from '../services/lessonSummary.js'
import { revisionView, setOverride, addManual, addFromApproval } from '../services/hifzRevision.js'
import RevisionItem from '../models/RevisionItem.js'
import { OVERRIDES } from '../utils/hifzLadder.js'
import { prepareLesson, afterLessonSaved, nextLesson, updateLessonState, refLabel, lessonFields, LessonError } from '../services/lessonFlow.js'
import { viewerStudentScope } from '../services/studentRisk.js'
import TutorProfile from '../models/TutorProfile.js'
import { currentShiftDate } from './portalScheduleController.js'
import PermanentLesson from '../models/PermanentLesson.js'
import CurriculumItem from '../models/CurriculumItem.js'
import Student from '../models/Student.js'
import { logActivity } from '../utils/activityLogger.js'
import { createNotification, notifyRoles } from './portalNotificationController.js'
import { summarizeLesson, detailLessonItems } from './portalStudentProgressController.js'

// ─── Daily Lesson Entries ───

// Approvers and the office act for any student; a tutor only for the students
// they teach now (open assignments + active slots — studentRisk#viewerStudentScope).
const actsForAnyStudent = (req) => req.userPermissions?.has('lesson.approve') || req.userPermissions?.has('student.update')

async function isOwnStudent(req, studentId) {
  if (actsForAnyStudent(req)) return true
  const scope = await viewerStudentScope(req)
  return scope === null || scope.includes(String(studentId))
}

async function myTutorId(req) {
  if (req.user?.linkedTutorId) return String(req.user.linkedTutorId)
  const tp = await TutorProfile.findOne({ userId: req.user?._id }).select('_id').lean()
  return tp ? String(tp._id) : null
}

export async function listLessons(req, res) {
  try {
    // Log-only restriction: these users may log lessons but must not browse the
    // daily lessons list on the Lessons page — they review lessons from a student's
    // Progress page instead. Short-circuit to an empty page (frontend hides the list).
    if (req.userPermissions?.has('lesson.log_only')) {
      return res.json({ records: [], total: 0, page: 1, pages: 1, logOnly: true })
    }
    const pg = Math.max(1, parseInt(req.query.page, 10) || 1)
    const lim = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 30))
    const { studentId, tutorId, dateFrom, dateTo, kind, search, sort } = req.query

    const filter = {}
    // Scope: students see only their own, tutors see only their students
    if (req.user.linkedStudentId) {
      filter.studentId = req.user.linkedStudentId
    } else if (req.user.linkedTutorId) {
      filter.tutorId = req.user.linkedTutorId
      if (studentId) filter.studentId = studentId
    } else {
      if (studentId) filter.studentId = studentId
      if (tutorId) filter.tutorId = tutorId
    }
    if (kind) filter.kind = kind
    if (dateFrom || dateTo) {
      filter.date = {}
      if (dateFrom) filter.date.$gte = new Date(dateFrom)
      if (dateTo) filter.date.$lte = new Date(dateTo)
    }
    if (search) {
      const regex = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      filter.$or = [{ customText: regex }, { notes: regex }]
    }

    const total = await LessonEntry.countDocuments(filter)
    const pages = Math.ceil(total / lim) || 1
    const safePage = Math.min(pg, pages)

    let sortObj = { date: -1 }
    if (sort === 'date') sortObj = { date: 1 }
    if (sort === '-date') sortObj = { date: -1 }

    const records = await LessonEntry.find(filter)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId')
      .populate('items.curriculumItemId', 'label track type')
      .sort(sortObj)
      .skip((safePage - 1) * lim)
      .limit(lim)
      .lean()

    res.json({ records, total, page: safePage, pages })
  } catch (err) {
    console.error('List lessons error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function createLesson(req, res) {
  try {
    const { sessionId, studentId, tutorId, date, classStart, classEnd, kind, items, customText, notes } = req.body
    if (!studentId || !tutorId || !date) {
      return res.status(400).json({ error: 'studentId, tutorId, and date are required' })
    }

    // The class (when given) must be this student's; a tutor logs only for
    // their own students, or for a class of their own (a substitute's).
    let session = null
    if (sessionId) {
      session = /^[a-f0-9]{24}$/i.test(String(sessionId)) ? await ClassSession.findById(sessionId) : null
      if (!session) return res.status(404).json({ error: 'Class not found' })
      if (String(session.studentId) !== String(studentId)) return res.status(400).json({ error: 'That class belongs to another student' })
    }
    if (!actsForAnyStudent(req)) {
      const mine = session && String(session.tutorId) === (await myTutorId(req))
      if (session ? !mine : !(await isOwnStudent(req, studentId))) {
        return res.status(403).json({ error: 'You can only log lessons for your own students and classes.' })
      }
    }

    // Structured (Phase 2) items are checked and their words counted here.
    const prepared = await prepareLesson(req.body, { userId: req.user?._id })
    const fields = {
      studentId, tutorId,
      date: new Date(date),
      classStart: classStart || '',
      classEnd: classEnd || '',
      kind: kind || 'daily',
      customText: customText || '',
      notes: notes || '',
      ...prepared,
      items: prepared.items.length ? prepared.items : (items || []),
    }

    // One lesson per class: a lesson for a class that already has one updates it.
    let entry = session?.lessonEntryId ? await LessonEntry.findById(session.lessonEntryId) : null
    if (!entry && session) entry = await LessonEntry.findOne({ sessionId: session._id }).sort({ createdAt: 1 })
    const firstSave = !entry
    if (entry) {
      entry.set(lessonFields(fields))
      await entry.save()
    } else {
      entry = await LessonEntry.create({ sessionId: session?._id, ...fields })
    }
    if (session) {
      session.lessonEntryId = entry._id
      session.needsLessonLog = false
      await session.save()
    }
    await afterLessonSaved(entry, { isNew: firstSave, userId: req.user?._id })

    await logActivity({
      level: 'info',
      category: 'lesson',
      action: 'lesson_logged',
      message: `Daily lesson logged for student ${studentId}`,
      req,
      meta: { lessonId: entry._id },
    })

    const populated = await LessonEntry.findById(entry._id)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId')
      .populate('items.curriculumItemId', 'label track type')
      .lean()

    res.status(201).json(populated)
  } catch (err) {
    if (err instanceof LessonError) return res.status(err.status).json({ error: err.message })
    console.error('Create lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function getLesson(req, res) {
  try {
    const entry = await LessonEntry.findById(req.params.id)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId')
      .populate('items.curriculumItemId', 'label track type meta.contentRef meta.arabic')
      .lean()

    if (!entry) return res.status(404).json({ error: 'Lesson not found' })
    // A student may open only their own lesson (404, not 403, so ids can't be probed).
    if (isStudentAccount(req) && String(entry.studentId?._id || entry.studentId) !== String(req.user.linkedStudentId)) {
      return res.status(404).json({ error: 'Lesson not found' })
    }
    res.json(entry)
  } catch (err) {
    console.error('Get lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ─── Permanent Lessons ───

export async function listPermanentLessons(req, res) {
  try {
    const pg = Math.max(1, parseInt(req.query.page, 10) || 1)
    const lim = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 30))
    const { studentId, tutorId, status } = req.query

    const filter = {}
    // Scope: students see only their own, tutors see only their students
    if (req.user.linkedStudentId) {
      filter.studentId = req.user.linkedStudentId
    } else if (req.user.linkedTutorId) {
      filter.tutorId = req.user.linkedTutorId
      if (studentId) filter.studentId = studentId
    } else {
      if (studentId) filter.studentId = studentId
      if (tutorId) filter.tutorId = tutorId
    }
    if (status) filter.status = status

    const total = await PermanentLesson.countDocuments(filter)
    const pages = Math.ceil(total / lim) || 1
    const safePage = Math.min(pg, pages)

    const records = await PermanentLesson.find(filter)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId')
      .populate('curriculumItemId', 'label track type')
      .populate('submittedBy', 'displayName')
      .populate('approvedBy', 'displayName')
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * lim)
      .limit(lim)
      .lean()

    // Stats — use the same scoped filter
    const statsId = filter.studentId || filter.tutorId ? filter : {}
    const statusStats = await PermanentLesson.aggregate([
      ...(Object.keys(statsId).length ? [{ $match: statsId }] : []),
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ])

    res.json({ records, total, page: safePage, pages, statusStats })
  } catch (err) {
    console.error('List permanent lessons error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function submitPermanentLesson(req, res) {
  try {
    const { studentId, tutorId, curriculumItemId, completedDate, videoUrl, notes } = req.body
    if (!studentId || !tutorId || !curriculumItemId) {
      return res.status(400).json({ error: 'studentId, tutorId, and curriculumItemId are required' })
    }

    // Check if already submitted for this item
    const existing = await PermanentLesson.findOne({
      studentId, curriculumItemId, status: { $in: ['pending_approval', 'approved'] },
    })
    if (existing) {
      return res.status(400).json({ error: 'This item is already submitted or approved' })
    }

    const lesson = await PermanentLesson.create({
      studentId, tutorId, curriculumItemId,
      completedDate: completedDate ? new Date(completedDate) : new Date(),
      status: 'pending_approval',
      video: videoUrl ? {
        received: true,
        receivedAt: new Date(),
        externalUrl: videoUrl,
        status: 'uploaded',
      } : {},
      submittedBy: req.userId,
      notes: notes || '',
    })

    await logActivity({
      level: 'info',
      category: 'lesson',
      action: 'permanent_lesson_submitted',
      message: `Permanent lesson submitted for student ${studentId}`,
      req,
      meta: { permanentLessonId: lesson._id },
    })

    const populated = await PermanentLesson.findById(lesson._id)
      .populate('studentId', 'name rollNo')
      .populate('tutorId', 'name tutorId')
      .populate('curriculumItemId', 'label track type')
      .lean()

    await notifyRoles(['super_admin', 'admin', 'qci', 'qcm'], {
      type: 'lesson_submitted',
      title: 'Lesson Pending Approval',
      body: `${populated.tutorId?.name || 'A tutor'} submitted "${populated.curriculumItemId?.label || 'a lesson'}" for ${populated.studentId?.name || 'a student'}.`,
      payload: { permanentLessonId: lesson._id },
    })

    res.status(201).json(populated)
  } catch (err) {
    console.error('Submit permanent lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function approvePermanentLesson(req, res) {
  try {
    const lesson = await PermanentLesson.findById(req.params.id)
    if (!lesson) return res.status(404).json({ error: 'Permanent lesson not found' })
    if (lesson.status !== 'pending_approval') {
      return res.status(400).json({ error: 'Lesson is not pending approval' })
    }

    lesson.status = 'approved'
    lesson.approvedBy = req.userId
    lesson.approvedAt = new Date()
    lesson.notes = req.body.notes || lesson.notes
    await lesson.save()
    // A Hifz surah approved → it joins the student's revision ladder (D2).
    await addFromApproval(lesson)

    if (lesson.submittedBy && lesson.submittedBy.toString() !== req.userId.toString()) {
      await createNotification({
        userId: lesson.submittedBy,
        type: 'lesson_approved',
        title: 'Lesson Approved',
        body: 'Your submitted lesson has been approved.',
        payload: { permanentLessonId: lesson._id },
      })
    }

    await logActivity({
      level: 'info',
      category: 'lesson',
      action: 'permanent_lesson_approved',
      message: `Permanent lesson approved: ${lesson._id}`,
      req,
      meta: { permanentLessonId: lesson._id },
    })

    res.json({ message: 'Approved', lesson })
  } catch (err) {
    console.error('Approve permanent lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function rejectPermanentLesson(req, res) {
  try {
    const lesson = await PermanentLesson.findById(req.params.id)
    if (!lesson) return res.status(404).json({ error: 'Permanent lesson not found' })
    if (lesson.status !== 'pending_approval') {
      return res.status(400).json({ error: 'Lesson is not pending approval' })
    }

    lesson.status = 'rejected'
    lesson.rejectionReason = req.body.reason || ''
    lesson.approvedBy = req.userId
    lesson.approvedAt = new Date()
    await lesson.save()

    if (lesson.submittedBy && lesson.submittedBy.toString() !== req.userId.toString()) {
      await createNotification({
        userId: lesson.submittedBy,
        type: 'lesson_rejected',
        title: 'Lesson Rejected',
        body: `Your submitted lesson was rejected.${lesson.rejectionReason ? ' Reason: ' + lesson.rejectionReason : ''}`,
        payload: { permanentLessonId: lesson._id },
      })
    }

    await logActivity({
      level: 'info',
      category: 'lesson',
      action: 'permanent_lesson_rejected',
      message: `Permanent lesson rejected: ${lesson._id}`,
      req,
      meta: { permanentLessonId: lesson._id },
    })

    res.json({ message: 'Rejected', lesson })
  } catch (err) {
    console.error('Reject permanent lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// DELETE /portal/lessons/permanent/:id
// Approvers (lesson.approve) may delete any permanent lesson — e.g. one approved
// by mistake or logged against the wrong student. A tutor (lesson.log) may only
// withdraw their OWN submission that hasn't been approved yet. Nothing else is
// stored off an approval — progress, reports and certificates all read the
// approved records live — so removing the document fully reverts it, and the
// curriculum item becomes submittable again.
export async function deletePermanentLesson(req, res) {
  try {
    const lesson = await PermanentLesson.findById(req.params.id)
      .populate('studentId', 'name')
      .populate('curriculumItemId', 'label')
    if (!lesson) return res.status(404).json({ error: 'Permanent lesson not found' })

    const canApprove = req.userPermissions.has('lesson.approve')
    const ownPending = req.userPermissions.has('lesson.log')
      && lesson.status !== 'approved'
      && (String(lesson.submittedBy || '') === String(req.userId)
        || (req.user.linkedTutorId && String(lesson.tutorId) === String(req.user.linkedTutorId)))
    if (!canApprove && !ownPending) {
      return res.status(403).json({ error: 'You can only delete your own lessons that are not yet approved' })
    }

    await lesson.deleteOne()

    await logActivity({
      level: 'warning',
      category: 'lesson',
      action: 'permanent_lesson_deleted',
      message: `Permanent lesson deleted: "${lesson.curriculumItemId?.label || lesson.curriculumItemId}" for ${lesson.studentId?.name || lesson.studentId} (was ${lesson.status})`,
      req,
      meta: { permanentLessonId: lesson._id, status: lesson.status },
    })

    res.json({ message: 'Permanent lesson deleted' })
  } catch (err) {
    console.error('Delete permanent lesson error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ─── Student progress (approved permanent lessons) ───

export async function getStudentProgress(req, res) {
  try {
    const { studentId } = req.params
    if (rejectForeignStudent(req, res, studentId)) return
    const { dateFrom, dateTo } = req.query
    const dateFilter = {}
    if (dateFrom) dateFilter.$gte = new Date(dateFrom)
    if (dateTo) dateFilter.$lte = new Date(dateTo)
    const hasDateFilter = Object.keys(dateFilter).length > 0

    const [approved, student] = await Promise.all([
      PermanentLesson.find({ studentId, status: 'approved', ...(hasDateFilter ? { completedDate: dateFilter } : {}) })
        .populate('curriculumItemId', 'label track type order meta')
        .populate('tutorId', 'name tutorId')
        .sort({ completedDate: 1 })
        .limit(500)
        .lean(),
      Student.findById(studentId).select('joiningDate createdAt').lean(),
    ])

    // Group by track
    const byTrack = {}
    for (const lesson of approved) {
      const track = lesson.curriculumItemId?.track || 'unknown'
      if (!byTrack[track]) byTrack[track] = []
      byTrack[track].push(lesson)
    }

    const joiningDate = student?.joiningDate || student?.createdAt || null

    res.json({ total: approved.length, byTrack, lessons: approved, joiningDate })
  } catch (err) {
    console.error('Get student progress error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /summary/:studentId?from&to (lesson.read) — the A5 range summary for My
// Progress; a student account reads only its own.
export async function getLessonSummary(req, res) {
  try {
    const { studentId } = req.params
    if (rejectForeignStudent(req, res, studentId)) return
    if (!/^[a-f0-9]{24}$/i.test(String(studentId)) || !(await Student.exists({ _id: studentId }))) {
      return res.status(404).json({ error: 'Student not found' })
    }
    res.json(await studentSummary(studentId, parseRange(req.query)))
  } catch (err) {
    console.error('Lesson summary error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /forecast/:studentId (lesson.read) — the A7 forecast for My Progress.
export async function getLessonForecast(req, res) {
  try {
    const { studentId } = req.params
    if (rejectForeignStudent(req, res, studentId)) return
    if (!/^[a-f0-9]{24}$/i.test(String(studentId)) || !(await Student.exists({ _id: studentId }))) {
      return res.status(404).json({ error: 'Student not found' })
    }
    // Dec 2026: one forecast per subject in the setup (Qaida and Hifz too).
    const [quran, subjects] = await Promise.all([quranForecast(studentId), subjectForecasts(studentId)])
    res.json({ ...quran, subjects })
  } catch (err) {
    console.error('Lesson forecast error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ── Hifz revision ladder (D2) ──
const okId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))

// GET /revision/:studentId — due (latest first) and upcoming surahs. A student reads their own.
export async function getRevision(req, res) {
  try {
    const { studentId } = req.params
    if (rejectForeignStudent(req, res, studentId)) return
    if (!okId(studentId) || !(await Student.exists({ _id: studentId }))) return res.status(404).json({ error: 'Student not found' })
    if (!isStudentAccount(req) && !(await isOwnStudent(req, studentId))) return res.status(404).json({ error: 'Student not found' })
    res.json(await revisionView(studentId))
  } catch (err) { lessonFail(res, err, 'Hifz revision') }
}

// POST /revision/:studentId { n } — add a memorised surah by hand.
export async function addRevision(req, res) {
  try {
    const { studentId } = req.params
    const n = Math.round(Number(req.body?.n))
    if (!okId(studentId) || !(await Student.exists({ _id: studentId }))) return res.status(404).json({ error: 'Student not found' })
    if (!(await isOwnStudent(req, studentId))) return res.status(404).json({ error: 'Student not found' })
    if (!(n >= 1 && n <= 114)) return res.status(400).json({ error: 'Pick a surah' })
    await addManual(studentId, n)
    res.status(201).json(await revisionView(studentId))
  } catch (err) { lessonFail(res, err, 'Add Hifz revision') }
}

// PATCH /revision/:studentId/:itemId { override: today|tomorrow|daily|ladder }
export async function overrideRevision(req, res) {
  try {
    const { studentId, itemId } = req.params
    if (!okId(studentId) || !okId(itemId)) return res.status(404).json({ error: 'Not found' })
    if (!(await isOwnStudent(req, studentId))) return res.status(404).json({ error: 'Not found' })
    if (!OVERRIDES.includes(req.body?.override)) return res.status(400).json({ error: 'Choose today, tomorrow, daily or ladder' })
    const item = await setOverride(studentId, itemId, req.body.override, req.user._id)
    if (!item) return res.status(404).json({ error: 'Not found' })
    res.json(await revisionView(studentId))
  } catch (err) { lessonFail(res, err, 'Hifz revision override') }
}

// DELETE /revision/:studentId/:itemId — take a surah off the ladder.
export async function removeRevision(req, res) {
  try {
    const { studentId, itemId } = req.params
    if (!okId(studentId) || !okId(itemId)) return res.status(404).json({ error: 'Not found' })
    if (!(await isOwnStudent(req, studentId))) return res.status(404).json({ error: 'Not found' })
    const r = await RevisionItem.deleteOne({ _id: itemId, studentId })
    if (!r.deletedCount) return res.status(404).json({ error: 'Not found' })
    res.json(await revisionView(studentId))
  } catch (err) { lessonFail(res, err, 'Remove Hifz revision') }
}

export async function getStudentCurriculumView(req, res) {
  try {
    const { studentId } = req.params
    if (rejectForeignStudent(req, res, studentId)) return

    const [allItems, approved] = await Promise.all([
      CurriculumItem.find({ active: { $ne: false } })
        .select('track type label order parentId meta')
        .sort({ track: 1, order: 1 })
        .lean(),
      PermanentLesson.find({ studentId, status: 'approved' })
        .populate('tutorId', 'name tutorId')
        .select('curriculumItemId completedDate tutorId notes')
        .lean(),
    ])

    // Build a completed items map
    const completedMap = {}
    for (const pl of approved) {
      const key = pl.curriculumItemId?.toString()
      if (key) {
        completedMap[key] = {
          completed: true,
          completedDate: pl.completedDate,
          tutorName: pl.tutorId?.name,
          notes: pl.notes,
        }
      }
    }

    // Group by track
    const trackMap = {}
    for (const item of allItems) {
      if (!trackMap[item.track]) trackMap[item.track] = { track: item.track, items: [], completedCount: 0, totalCount: 0 }
      const entry = {
        _id: item._id,
        label: item.label,
        type: item.type,
        order: item.order,
        meta: item.meta,
        completed: !!completedMap[item._id.toString()],
        completedDate: completedMap[item._id.toString()]?.completedDate,
        tutorName: completedMap[item._id.toString()]?.tutorName,
      }
      trackMap[item.track].items.push(entry)
      trackMap[item.track].totalCount++
      if (entry.completed) trackMap[item.track].completedCount++
    }

    const tracks = Object.values(trackMap)
    res.json({ tracks, totalCompleted: approved.length, totalItems: allItems.length })
  } catch (err) {
    console.error('Student curriculum view error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /portal/lessons/history/:studentId — paginated daily-lesson history shaped
// exactly like the staff-facing /portal/student-progress/:id/lessons feed, but
// gated by `lesson.read` so a STUDENT can review their own lessons on My Progress.
// Scope mirrors listLessons: a student only ever sees their own entries, a tutor
// only entries they logged.
export async function getStudentLessonHistory(req, res) {
  try {
    const { studentId } = req.params

    if (req.user.linkedStudentId && String(req.user.linkedStudentId) !== String(studentId)) {
      return res.status(403).json({ error: 'You do not have access to this student' })
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10))

    const filter = { studentId }
    if (req.user.linkedTutorId) filter.tutorId = req.user.linkedTutorId
    if (req.query.dateFrom || req.query.dateTo) {
      filter.date = {}
      if (req.query.dateFrom) filter.date.$gte = new Date(req.query.dateFrom)
      if (req.query.dateTo) filter.date.$lte = new Date(req.query.dateTo)
    }

    const total = await LessonEntry.countDocuments(filter)
    const lessons = await LessonEntry.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('tutorId', 'name tutorId')
      .populate('items.curriculumItemId', 'label track')
      .lean()

    const records = lessons.map(l => ({
      _id: l._id,
      date: l.date,
      kind: l.kind,
      classStart: l.classStart || '',
      classEnd: l.classEnd || '',
      taught: summarizeLesson(l),
      notes: l.notes || '',
      tutorName: l.tutorId?.name || '',
      track: l.items?.[0]?.curriculumItemId?.track || '',
      items: detailLessonItems(l),
      customText: l.customText || '',
      // Phase 2 — absent (null) on older rows.
      quality: l.quality || '',
      wordsRead: l.wordsRead ?? null,
    }))

    res.json({ records, total, page, pages: Math.max(1, Math.ceil(total / limit)) })
  } catch (err) {
    console.error('Student lesson history error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ─── Phase 2: the class flow (A1–A4) ───

const oid = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''))
const lessonFail = (res, err, what) => {
  if (err instanceof LessonError) return res.status(err.status).json({ error: err.message })
  console.error(`${what} error:`, err)
  return res.status(500).json({ error: 'Server error' })
}

// GET /next/:studentId — the class runner's one call: continue-from, how the
// class opens, the checklist, today's revision pop-ups and open revise items.
export async function getNextLesson(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    res.json(await nextLesson(req.params.studentId))
  } catch (err) { lessonFail(res, err, 'Next lesson') }
}

// GET /today — a student account's class(es) in the shift in progress and
// what was logged, marks included (the "Today's class" card for Meet classes).
export async function getTodayForStudent(req, res) {
  try {
    if (!isStudentAccount(req)) return res.status(403).json({ error: 'For student accounts' })
    const studentId = req.user.linkedStudentId
    const shift = currentShiftDate()
    const from = new Date(`${shift}T00:00:00Z`)
    const to = new Date(from.getTime() + 2 * 86400_000)
    const sessions = await ClassSession.find({ studentId, date: { $gte: from, $lt: to } })
      .populate('tutorId', 'name').sort({ date: 1, scheduledStart: 1 }).lean()
    const entries = await LessonEntry.find({ studentId, sessionId: { $in: sessions.map(s => s._id) } })
      .populate('items.curriculumItemId', 'label track meta.contentRef').lean()
    const bySession = new Map(entries.map(e => [String(e.sessionId), e]))
    const settings = await LessonSettings.getSettings()
    res.json({
      shift,
      opening: (settings.openingSequence || []).filter(o => o.enabled).map(o => ({ key: o.key, label: o.label, contentKey: o.ref })),
      classes: sessions.map(s => {
        const e = bySession.get(String(s._id))
        return {
          sessionId: String(s._id), status: s.status, date: s.date, start: s.scheduledStart, end: s.scheduledEnd,
          tutorName: s.tutorId?.name || '',
          lesson: e ? {
            id: String(e._id), quality: e.quality || '', wordsRead: e.wordsRead ?? null, notes: e.notes || '',
            items: (e.items || []).map(it => ({
              label: it.curriculumItemId?.label || refLabel(it.ref) || it.ayah || '',
              ref: it.ref || null, contentRef: it.curriculumItemId?.meta?.contentRef || '',
              quality: it.quality || '', words: it.words ?? null, mistakes: it.mistakes || [],
            })),
          } : null,
        }
      }),
    })
  } catch (err) { lessonFail(res, err, 'Today') }
}

// PUT /state/:studentId — the student's class checklist (student.update) and
// revision mode / target date (any lesson logger).
export async function updateStudentLessonState(req, res) {
  try {
    if (!oid(req.params.studentId)) return res.status(404).json({ error: 'Student not found' })
    const body = req.body || {}
    if (body.checklist !== undefined && !req.userPermissions?.has('student.update')) {
      return res.status(403).json({ error: 'Changing the class checklist needs student editing rights' })
    }
    const student = await Student.findById(req.params.studentId).select('_id').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })
    const state = await updateLessonState(req.params.studentId, body)
    res.json({ checklist: state.checklist || [], revisionMode: Boolean(state.revisionMode), targetKhatmDate: state.targetKhatmDate || null })
  } catch (err) { lessonFail(res, err, 'Lesson state') }
}

function lessonSettingsView(s) {
  const o = s.toObject ? s.toObject() : s
  return {
    openingSequence: o.openingSequence, popups: o.popups, missed: o.missed, ladder: o.ladder,
    testDay: o.testDay, mushaf: o.mushaf, updatedAt: o.updatedAt,
  }
}

// GET /settings/missed-preview (lesson.settings) — what the auto-missed job
// would mark right now. Read-only: the client checks it before switching on.
export async function getAutoMissedPreview(req, res) {
  try {
    res.json(await previewAutoMissed())
  } catch (err) { lessonFail(res, err, 'Missed classes preview') }
}

// GET /settings — how classes open and the pop-up rules (anyone who logs lessons reads them).
export async function getLessonSettings(req, res) {
  try {
    res.json(lessonSettingsView(await LessonSettings.getSettings()))
  } catch (err) { lessonFail(res, err, 'Lesson settings') }
}

const clampInt = (v, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined }
const DAY = /^\d{4}-\d{2}-\d{2}$/

// PUT /settings (lesson.settings) — only known fields; content stays as keys.
export async function updateLessonSettings(req, res) {
  try {
    const b = req.body || {}
    const s = await LessonSettings.getSettings()
    if (Array.isArray(b.openingSequence)) {
      s.openingSequence = b.openingSequence.slice(0, 6).filter(x => x?.key && x?.label).map(x => ({
        key: String(x.key).slice(0, 40), label: String(x.label).slice(0, 80), ref: String(x.ref || '').slice(0, 120), enabled: x.enabled !== false,
      }))
    }
    if (Array.isArray(b.popups)) {
      const byKey = new Map(s.popups.map(p => [p.key, p]))
      for (const x of b.popups) {
        const p = byKey.get(x?.key)
        if (!p) continue
        if (typeof x.enabled === 'boolean') p.enabled = x.enabled
        const every = clampInt(x.every, 1, 60); if (every != null) p.every = every
        if (p.key === 'qaida_lines') { const c = clampInt(x.count, 1, 6); if (c != null) p.count = c }
        if (['all', 'revision'].includes(x.who)) p.who = x.who
      }
    }
    if (b.missed) {
      const m = clampInt(b.missed.autoMarkAfterMinutes, 30, 720); if (m != null) s.missed.autoMarkAfterMinutes = m
      const t = clampInt(b.missed.streakThreshold, 2, 10); if (t != null) s.missed.streakThreshold = t
      if (typeof b.missed.jobEnabled === 'boolean' && b.missed.jobEnabled !== Boolean(s.missed.jobEnabled)) {
        // Switching it on starts from now: classes that ended before are never rewritten.
        s.missed.jobEnabled = b.missed.jobEnabled
        if (b.missed.jobEnabled) s.missed.enabledAt = new Date()
      }
      if (Array.isArray(b.missed.notifyRoles)) {
        const roles = b.missed.notifyRoles.map(String).filter(r => /^[a-z_]{2,40}$/.test(r))
        s.missed.notifyRoles = [...new Set(roles)].slice(0, 10)
      }
    }
    if (Array.isArray(b.testDay?.holidays)) s.testDay.holidays = [...new Set(b.testDay.holidays.map(String).filter(d => DAY.test(d)))].sort().slice(0, 60)
    if (b.testDay?.testDueDays != null) { const d = clampInt(b.testDay.testDueDays, 7, 90); if (d != null) s.testDay.testDueDays = d }
    if (b.mushaf?.linesPerPage != null) { const l = clampInt(b.mushaf.linesPerPage, 9, 18); if (l != null) s.mushaf.linesPerPage = l }
    s.updatedBy = req.user._id
    await s.save()
    await logActivity({ level: 'info', category: 'lesson', action: 'lesson_settings', message: `Lesson settings changed by ${req.user.displayName || req.user.email}`, req })
    res.json(lessonSettingsView(s))
  } catch (err) { lessonFail(res, err, 'Lesson settings') }
}
