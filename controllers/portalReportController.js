import Student from '../models/Student.js'
import PermanentLesson from '../models/PermanentLesson.js'
import Assessment from '../models/Assessment.js'
import TutorAttendance from '../models/TutorAttendance.js'
import LessonEntry from '../models/LessonEntry.js'
import Assignment from '../models/Assignment.js'
import { assessmentBreakdown } from '../utils/assessmentScore.js'
import { parseRange } from '../services/lessonSummary.js'
import { viewerStudentScope } from '../services/studentRisk.js'
import { weakStudentsReport, absencesReport } from '../services/progressReports.js'
import { retentionReport } from '../services/retentionReport.js'

export async function getStudentReport(req, res) {
  try {
    const { studentId } = req.params
    const { dateFrom, dateTo } = req.query

    const student = await Student.findById(studentId)
      .populate('familyId', 'familyCode')
      .lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })

    // Build optional date filter
    const dateFilter = {}
    if (dateFrom) dateFilter.$gte = new Date(dateFrom)
    if (dateTo) { const d = new Date(dateTo); d.setHours(23, 59, 59, 999); dateFilter.$lte = d }
    const hasDateFilter = Object.keys(dateFilter).length > 0

    // Progress (approved permanent lessons)
    const progressQuery = { studentId, status: 'approved' }
    if (hasDateFilter) progressQuery.completedDate = dateFilter
    const progress = await PermanentLesson.find(progressQuery)
      .populate('curriculumItemId', 'label track type order')
      .populate('tutorId', 'name tutorId')
      .sort({ completedDate: 1 })
      .lean()

    // Assessments — the full template is needed to label + score each response.
    const assessQuery = { studentId }
    if (hasDateFilter) assessQuery.date = dateFilter
    const assessmentDocs = await Assessment.find(assessQuery)
      .populate('templateId')
      .populate('testTeacherId', 'name tutorId')
      .populate('regularTeacherId', 'name tutorId')
      .sort({ date: -1 })
      .lean()

    const assessments = assessmentDocs.map(a => {
      const breakdown = assessmentBreakdown(a.templateId, a.responses || [])
      const nums = breakdown.map(b => b.score).filter(n => typeof n === 'number')
      // Older records were saved before scoring existed — derive on read.
      const overallScore = a.overallScore != null
        ? a.overallScore
        : (nums.length ? Math.round(nums.reduce((x, y) => x + y, 0) / nums.length) : null)
      return {
        _id: a._id,
        date: a.date,
        scope: a.scope,
        attendance: a.attendance,
        overallScore,
        examinerNotes: a.examinerNotes || '',
        templateName: a.templateId?.name || '',
        templateId: a.templateId ? { _id: a.templateId._id, name: a.templateId.name } : null,
        testTeacher: a.testTeacherId?.name || '',
        regularTeacher: a.regularTeacherId?.name || '',
        breakdown,
      }
    })

    // Recent lessons — flattened for display (label + coverage per logged item).
    const lessonQuery = { studentId }
    if (hasDateFilter) lessonQuery.date = dateFilter
    const lessonDocs = await LessonEntry.find(lessonQuery)
      .populate('items.curriculumItemId', 'label track')
      .populate('tutorId', 'name tutorId')
      .sort({ date: -1 })
      .limit(50)
      .lean()

    const recentLessons = lessonDocs.map(l => ({
      _id: l._id,
      date: l.date,
      kind: l.kind || 'daily',
      classStart: l.classStart || '',
      classEnd: l.classEnd || '',
      tutorName: l.tutorId?.name || '',
      customText: l.customText || '',
      notes: l.notes || '',
      // Track shown on the row = the first item's track (rows are per class).
      track: l.items?.find(it => it.curriculumItemId?.track)?.curriculumItemId?.track || '',
      items: (l.items || []).map(it => ({
        label: it.curriculumItemId?.label || '',
        track: it.curriculumItemId?.track || '',
        portion: it.portion || '',
        fromUnit: it.fromUnit || '',
        toUnit: it.toUnit || '',
        fromPage: it.fromPage ?? null,
        toPage: it.toPage ?? null,
        fromLine: it.fromLine ?? null,
        toLine: it.toLine ?? null,
        ayah: it.ayah || '',
      })),
    }))

    // Assignment history
    const assignments = await Assignment.find({ studentId })
      .populate('tutorId', 'name tutorId')
      .sort({ startDate: -1 })
      .lean()

    // Group progress by track
    const progressByTrack = {}
    for (const p of progress) {
      const track = p.curriculumItemId?.track || 'unknown'
      if (!progressByTrack[track]) progressByTrack[track] = []
      progressByTrack[track].push(p)
    }

    res.json({
      student,
      progress: { total: progress.length, byTrack: progressByTrack, items: progress },
      assessments,
      recentLessons,
      assignments,
    })
  } catch (err) {
    console.error('Student report error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function getBulkReportData(req, res) {
  try {
    const { studentIds } = req.body
    if (!studentIds?.length) return res.status(400).json({ error: 'studentIds array is required' })
    if (studentIds.length > 200) return res.status(400).json({ error: 'Maximum 200 students per bulk report' })

    const students = await Student.find({ _id: { $in: studentIds } }).lean()

    // Batch all counts in aggregations instead of N+1
    const [progressCounts, lessonCounts, lastAssessments, currentAssignments] = await Promise.all([
      PermanentLesson.aggregate([
        { $match: { studentId: { $in: students.map(s => s._id) }, status: 'approved' } },
        { $group: { _id: '$studentId', count: { $sum: 1 } } },
      ]),
      LessonEntry.aggregate([
        { $match: { studentId: { $in: students.map(s => s._id) } } },
        { $group: { _id: '$studentId', count: { $sum: 1 } } },
      ]),
      Assessment.aggregate([
        { $match: { studentId: { $in: students.map(s => s._id) } } },
        { $sort: { date: -1 } },
        { $group: { _id: '$studentId', lastDate: { $first: '$date' }, score: { $first: '$overallScore' }, templateId: { $first: '$templateId' } } },
      ]),
      Assignment.find({ studentId: { $in: studentIds }, endDate: null })
        .populate('tutorId', 'name tutorId')
        .lean(),
    ])

    const progressMap = {}; progressCounts.forEach(p => { progressMap[p._id.toString()] = p.count })
    const lessonMap = {}; lessonCounts.forEach(l => { lessonMap[l._id.toString()] = l.count })
    const assessmentMap = {}; lastAssessments.forEach(a => { assessmentMap[a._id.toString()] = a.score ?? null })
    const assignmentMap = {}; currentAssignments.forEach(a => { assignmentMap[a.studentId.toString()] = a.tutorId?.name || null })

    const reports = students.map(student => {
      const sid = student._id.toString()
      return {
        student,
        progressCount: progressMap[sid] || 0,
        lessonCount: lessonMap[sid] || 0,
        lastAssessment: assessmentMap[sid],
        currentTutor: assignmentMap[sid],
      }
    })

    res.json(reports)
  } catch (err) {
    console.error('Bulk report error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

export async function getTutorPerformance(req, res) {
  try {
    const { tutorId, month, year } = req.query
    if (!tutorId || !month || !year) {
      return res.status(400).json({ error: 'tutorId, month, and year are required' })
    }

    const startDate = new Date(year, month - 1, 1)
    const endDate = new Date(year, month, 0, 23, 59, 59)

    const attendance = await TutorAttendance.find({
      tutorId, date: { $gte: startDate, $lte: endDate },
    }).sort({ date: 1 }).lean()

    const lessonsLogged = await LessonEntry.countDocuments({
      tutorId, date: { $gte: startDate, $lte: endDate },
    })

    const permanentSubmitted = await PermanentLesson.countDocuments({
      tutorId, createdAt: { $gte: startDate, $lte: endDate },
    })

    const permanentApproved = await PermanentLesson.countDocuments({
      tutorId, status: 'approved', approvedAt: { $gte: startDate, $lte: endDate },
    })

    const assignedStudents = await Assignment.find({ tutorId, endDate: null })
      .populate('studentId', 'name rollNo')
      .lean()

    const presentDays = attendance.filter(a => a.status === 'present').length
    const absentDays = attendance.filter(a => a.status === 'absent' || a.status === 'partial').length
    const totalDays = presentDays + absentDays
    const attendanceRate = totalDays > 0 ? Math.round((presentDays / totalDays) * 100) : null

    res.json({
      attendanceRecords: attendance,
      attendance: attendanceRate,
      presentDays,
      absentDays,
      totalHours: Math.round(attendance.reduce((sum, a) => sum + (a.totalHours || 0), 0) * 10) / 10,
      lessonsLogged,
      permanentSubmitted,
      permanentApproved,
      assignedStudents: assignedStudents.length,
      assignedStudentsList: assignedStudents,
    })
  } catch (err) {
    console.error('Tutor performance error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /reports/weak-students?from&to — Not good ratings, marks, words still to
// practise and needs-attention scores, worst first (Phase 2 A6). Tutors see
// only the students they teach.
export async function getWeakStudents(req, res) {
  try {
    res.json(await weakStudentsReport(await viewerStudentScope(req), parseRange(req.query)))
  } catch (err) {
    console.error('Weak students report error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /reports/absences?from&to — the student's own absences, most first;
// classes the tutor missed, nobody started or during leave are `excused`.
export async function getAbsences(req, res) {
  try {
    res.json(await absencesReport(await viewerStudentScope(req), parseRange(req.query)))
  } catch (err) {
    console.error('Absences report error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /reports/retention?from=YYYY-MM&to=YYYY-MM — per month: studying at the
// start, joins, left by reason, retention %; totals and where joins came from (D4).
export async function getRetention(req, res) {
  try {
    res.json(await retentionReport(req.query))
  } catch (err) {
    console.error('Retention report error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}
