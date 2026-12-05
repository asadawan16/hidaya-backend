// Phase 2 on top of the full demo seed, for an end-to-end check on a LOCAL
// database. Refuses any host but 127.0.0.1 / localhost.
//
//   set MONGODB_URI=mongodb://127.0.0.1:27017/hidaya-online
//   node seedDemo.js && node scripts/seed-demo-extras.mjs   # base data
//   node scripts/seed-phase2-demo.mjs                       # everything below
//   node scripts/seed-phase2-demo.mjs --now                 # only the classes around now
//
// Adds: the classroom switched on for everyone, QC members per tutor, six
// weeks of word-by-word lessons (Nazra, Qaida, Hifz) with marks and repeats, a
// struggling student (risk + missed in a row), Hifz surahs for the revision
// ladder, leaving reasons for retention, applicants on the Hiring board, and
// six classes starting around now (re-run with --now to move them).
import 'dotenv/config'
import mongoose from 'mongoose'

const ONLY_NOW = process.argv.includes('--now')
await mongoose.connect(process.env.MONGODB_URI)
const { host, name: dbName } = mongoose.connection
if (!['127.0.0.1', 'localhost'].includes(host)) {
  console.error(`Refusing: ${host}/${dbName} is not a local database.`)
  process.exit(1)
}
console.log(`Seeding Phase 2 demo into ${host}/${dbName}`)

const M = async (name) => (await import(`../models/${name}.js`)).default
const User = await M('User'), Role = await M('Role'), Student = await M('Student'), TutorProfile = await M('TutorProfile')
const ClassSlot = await M('ClassSlot'), ClassSession = await M('ClassSession'), LessonEntry = await M('LessonEntry')
const CurriculumItem = await M('CurriculumItem'), PermanentLesson = await M('PermanentLesson')
const ClassroomSettings = await M('ClassroomSettings'), StudentStatusHistory = await M('StudentStatusHistory')
const TutorApplication = await M('TutorApplication'), StudentClassLink = await M('StudentClassLink')
const { tokenFromRollNo } = await import('../models/StudentClassLink.js')
const { prepareLesson, afterLessonSaved } = await import('../services/lessonFlow.js')
const { refreshMissedStreak } = await import('../utils/sessionMissed.js')
const { refreshRisk } = await import('../services/studentRisk.js')
const { SURAH_AYAHS } = await import('../utils/quranIndex.js')

// ── helpers ────────────────────────────────────────────────────────────────
let seed = 7
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const pick = (a) => a[Math.floor(rnd() * a.length)]
const pad = (n) => String(n).padStart(2, '0')
const PKT = 5 * 60 * 60 * 1000
const pktNow = () => new Date(Date.now() + PKT) // read with getUTC*
const daysAgo = (n) => new Date(Date.now() - n * 86400000)

const roleId = async (key) => (await Role.findOne({ key }).select('_id').lean())?._id
const usersWithRole = async (key) => User.find({ roles: await roleId(key), status: 'active' }).sort({ email: 1 }).lean()

const tutors = await TutorProfile.find({}).sort({ tutorId: 1, name: 1 }).lean()
const tutorUser = new Map(tutors.map(t => [String(t._id), t.userId]))
const activeSlots = await ClassSlot.find({ active: true, meetLink: { $ne: DEMO_LINK() } }).lean()
const activeStudents = await Student.find({ status: 'active' }).lean()
const activeIds = new Set(activeStudents.map(s => String(s._id)))
function DEMO_LINK() { return 'https://meet.google.com/hid-demo-now' }

// One slot per active student (their main class), grouped by track.
const mainSlot = new Map()
for (const s of activeSlots) if (activeIds.has(String(s.studentId)) && !mainSlot.has(String(s.studentId))) mainSlot.set(String(s.studentId), s)
const byTrack = (tracks) => [...mainSlot.values()].filter(s => tracks.includes(s.track))

if (!ONLY_NOW) {
  // ── 1. Classroom on for everyone ─────────────────────────────────────────
  const cs = await ClassroomSettings.getSettings()
  cs.enabled = true
  cs.rollout = 'all'
  cs.lobby = 'everyone'
  await cs.save()
  console.log('1. Classroom: on, rollout = everyone')

  // ── 2. QC members per tutor ──────────────────────────────────────────────
  const [qci] = await usersWithRole('qci')
  const [qcm] = await usersWithRole('qcm')
  const [principal] = await usersWithRole('principal')
  for (const [i, t] of tutors.entries()) {
    const qc = [i % 2 ? qcm : qci, i < 3 ? principal : null].filter(Boolean).map(u => u._id)
    await TutorProfile.updateOne({ _id: t._id }, { qcUserIds: qc })
  }
  console.log(`2. QC members set on ${tutors.length} tutors (QCI / QCM alternate, principal on the first 3)`)

  // ── 3. Hifz surahs (the ladder copies approved Hifz surahs in) ───────────
  const hifzSurahs = ['Surah Yaseen', 'Surah Al-Mulk', 'Surah Ar-Rahman', 'Surah Al-Waqiah', 'Surah An-Naba']
  const hifzItems = []
  for (const [i, label] of hifzSurahs.entries()) {
    hifzItems.push(await CurriculumItem.findOneAndUpdate({ track: 'hifz', label }, { $setOnInsert: { track: 'hifz', type: 'surah', label, order: 100 + i, active: true } }, { upsert: true, new: true }))
  }
  const hifzSlots = byTrack(['hifz']).slice(0, 3)
  for (const s of hifzSlots) {
    for (const item of hifzItems.slice(0, 3 + Math.floor(rnd() * 2))) {
      await PermanentLesson.findOneAndUpdate(
        { studentId: s.studentId, curriculumItemId: item._id },
        { $setOnInsert: { studentId: s.studentId, tutorId: s.tutorId, curriculumItemId: item._id, completedDate: daysAgo(20 + Math.floor(rnd() * 60)), status: 'approved', approvedAt: daysAgo(10) } },
        { upsert: true })
    }
  }
  console.log(`3. Hifz: ${hifzItems.length} surah items, approved on ${hifzSlots.length} Hifz students`)

  // ── 4. Six weeks of word-by-word lessons ─────────────────────────────────
  const QUALITY = ['not_good', 'normal', 'good', 'good', 'excellent', 'excellent', 'superb']
  const KINDS = ['letter', 'harakat', 'madd', 'tajweed', 'harakat', 'letter']
  const quranMistakes = (ref, many) => {
    const n = many ? 3 + Math.floor(rnd() * 3) : (rnd() < 0.45 ? 0 : 1 + Math.floor(rnd() * 2))
    return Array.from({ length: n }, () => ({ verseKey: `${ref.surah}:${ref.ayahFrom + Math.floor(rnd() * (ref.ayahTo - ref.ayahFrom + 1))}`, position: 1 + Math.floor(rnd() * 4), kind: pick(KINDS) }))
  }

  const plans = [
    ...byTrack(['nazra', 'quran']).slice(0, 4).map((s, i) => ({ slot: s, kind: 'quran', surah: [2, 18, 36, 67][i], ayah: 1, weak: i === 3 })),
    ...byTrack(['qaida']).slice(0, 3).map((s, i) => ({ slot: s, kind: 'qaida', lesson: [2, 4, 8][i], page: 1, line: 1 })),
    ...hifzSlots.map((s, i) => ({ slot: s, kind: 'hifz', surah: [78, 67, 55][i], ayah: 1 })),
  ]
  let lessonCount = 0
  for (const plan of plans) {
    const { slot } = plan
    const sessions = await ClassSession.find({ studentId: slot.studentId, status: 'completed', date: { $gte: daysAgo(42) } }).sort({ date: 1 }).limit(24)
    const userId = tutorUser.get(String(slot.tutorId))
    let prev = null
    for (const [i, session] of sessions.entries()) {
      const late = i >= sessions.length - 5
      const quality = plan.weak && late ? 'not_good' : pick(QUALITY)
      let items
      if (plan.kind === 'qaida') {
        const qaida = (await import('../utils/qaidaIndex.js')).qaidaLesson(plan.lesson)
        const lines = qaida.pages[plan.page - 1].length
        const lineTo = Math.min(lines, plan.line + 1)
        const ref = { kind: 'qaida', qaidaLesson: plan.lesson, qaidaPage: plan.page, lineFrom: plan.line, lineTo }
        const mistakes = rnd() < 0.5 ? [{ qaidaLesson: plan.lesson, qaidaPage: plan.page, qaidaLine: plan.line, cell: Math.floor(rnd() * 4), kind: pick(['letter', 'harakat']) }] : []
        items = [{ ref, quality, mistakes }]
        if (lineTo >= lines) { plan.line = 1; if (plan.page < qaida.pages.length) plan.page++; else { plan.lesson++; plan.page = 1 } } else plan.line = lineTo + 1
      } else {
        const repeat = prev && rnd() < 0.15
        const ref = repeat ? prev : (() => {
          const max = SURAH_AYAHS[plan.surah - 1]
          if (plan.ayah > max) { plan.surah = plan.surah >= 114 ? 1 : plan.surah + 1; plan.ayah = 1 }
          const to = Math.min(SURAH_AYAHS[plan.surah - 1], plan.ayah + 2 + Math.floor(rnd() * 4))
          const r = { kind: 'quran', surah: plan.surah, ayahFrom: plan.ayah, ayahTo: to }
          plan.ayah = to + 1
          return r
        })()
        items = [{ ref, quality, portion: plan.kind === 'hifz' ? 'new' : '', mistakes: quranMistakes(ref, plan.weak && late) }]
        if (plan.kind === 'hifz' && prev) items.push({ ref: prev, quality: pick(QUALITY), portion: 'sabqi', mistakes: [] })
        prev = ref
      }
      const body = { schemaVersion: 2, items, opening: { dua: true, durood: true } }
      if (plan.kind === 'hifz' && i % 3 === 0) body.hifzRevision = [{ n: 36, grade: pick(['pass', 'strong', 'weak']) }]
      const prepared = await prepareLesson(body, { userId })
      await LessonEntry.deleteMany({ sessionId: session._id })
      const entry = await LessonEntry.create({
        sessionId: session._id, studentId: session.studentId, tutorId: session.tutorId, date: session.date,
        classStart: session.scheduledStart, classEnd: session.scheduledEnd, kind: 'daily', ...prepared,
      })
      session.lessonEntryId = entry._id
      session.needsLessonLog = false
      await session.save()
      await afterLessonSaved(entry, { isNew: true, userId })
      lessonCount++
    }
    if (plan.weak) {
      // The struggling student also missed their last three classes.
      const last = await ClassSession.find({ studentId: slot.studentId, date: { $lt: daysAgo(0) } }).sort({ date: -1 }).limit(3)
      for (const s of last) { s.status = 'missed'; s.missedReason = 'student_absent'; s.missedBy = 'tutor'; await s.save() }
      await refreshMissedStreak(slot.studentId)
    }
    await refreshRisk(slot.studentId, { notify: false })
  }
  const weakSlot = plans.find(p => p.weak)?.slot
  console.log(`4. Lessons: ${lessonCount} word-by-word lessons for ${plans.length} students` + (weakSlot ? ` (struggling: ${(await Student.findById(weakSlot.studentId).lean())?.name})` : ''))

  // ── 5. Leaving reasons + a year of joins/leaves for Retention ────────────
  const reasons = ['fees', 'timing', 'tutor', 'moved', 'finished', 'health', 'other']
  const left = await Student.find({ status: 'left' }).lean()
  const [admin] = await usersWithRole('admin')
  for (const [i, st] of left.entries()) {
    await StudentStatusHistory.deleteMany({ studentId: st._id, status: 'left' })
    await StudentStatusHistory.create({ studentId: st._id, status: 'left', effectiveDate: daysAgo(20 + i * 45), reasonCode: reasons[i % reasons.length], reasonNote: 'Demo reason', changedBy: admin?._id })
  }
  for (const [i, st] of activeStudents.entries()) {
    if (!(await StudentStatusHistory.exists({ studentId: st._id, status: 'active' }))) {
      await StudentStatusHistory.create({ studentId: st._id, status: 'active', effectiveDate: st.joiningDate || daysAgo(30 + i * 9), changedBy: admin?._id })
    }
  }
  console.log(`5. Retention: leaving reasons on ${left.length} left students, joins recorded`)

  // ── 6. Hiring board ───────────────────────────────────────────────────────
  await TutorApplication.deleteMany({ email: /@demo-applicant\.test$/ })
  const apps = [
    ['Ayesha Noor', 'applied', 1], ['Usman Farooq', 'applied', 4], ['Maryam Siddiqui', 'review', 2], ['Hamza Riaz', 'review', 6],
    ['Khadija Ali', 'interview', 3], ['Zainab Akhtar', 'training', 16], ['Bilal Hussain', 'test', 2], ['Saad Mehmood', 'documents', 9],
    ['Fatima Iqbal', 'rejected', 5],
  ]
  for (const [i, [name, stage, days]] of apps.entries()) {
    const at = daysAgo(days)
    await TutorApplication.create({
      name, email: `${name.split(' ')[0].toLowerCase()}@demo-applicant.test`, phone: `+92300${String(1000000 + i * 7919).slice(0, 7)}`,
      city: pick(['Lahore', 'Karachi', 'Islamabad', 'Multan']), country: 'Pakistan', gender: i % 2 ? 'male' : 'female',
      qualifications: pick(['Hafiz-e-Quran, BA Islamiat', 'Wifaq ul Madaris Aalima', 'MA Islamic Studies, Tajweed certificate']),
      experienceYears: 1 + (i % 6), subjects: i % 3 ? ['qaida', 'nazra', 'tajweed'] : ['hifz', 'nazra'],
      availability: 'Evenings 8 PM – 2 AM PKT', about: 'Applied through the careers page.', stage, stageEnteredAt: at,
      stageHistory: [{ stage: 'applied', at: daysAgo(days + 3) }, ...(stage !== 'applied' ? [{ stage, at }] : [])],
      ...(stage === 'test' || stage === 'documents' ? { testResults: [{ kind: 'recitation', score: 78 + i }, { kind: 'teaching', score: 70 + i }] } : {}),
      ...(stage === 'rejected' ? { rejectedReason: 'Tajweed below the required level' } : {}),
      createdAt: daysAgo(days + 3),
    })
  }
  console.log(`6. Hiring: ${apps.length} applicants across the stages (some stuck)`)
}

// ── 7. Classes around now ───────────────────────────────────────────────────
const now = pktNow()
const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes()
const today = now.toISOString().slice(0, 10)
const hhmm = (m) => `${pad(Math.floor(((m % 1440) + 1440) % 1440 / 60))}:${pad(((m % 60) + 60) % 60)}`
// Shift-day weekday: before 7 AM PKT we are still in yesterday's shift.
const shiftDay = new Date(`${today}T00:00:00Z`)
if (nowMin < 7 * 60) shiftDay.setUTCDate(shiftDay.getUTCDate() - 1)

const oldDemo = await ClassSlot.find({ meetLink: DEMO_LINK() }).select('_id').lean()
await ClassSession.deleteMany({ slotId: { $in: oldDemo.map(s => s._id) }, status: { $in: ['scheduled', 'missed'] } })
await ClassSlot.updateMany({ meetLink: DEMO_LINK() }, { active: false })

const base = Math.floor(nowMin / 5) * 5
const lessonStudents = await LessonEntry.distinct('studentId', { schemaVersion: 2 })
const withLessons = new Set(lessonStudents.map(String))
const plan = [[0, -5], [0, 40], [1, 0], [1, 30], [2, -15], [2, 60]] // [tutor index, start offset in minutes]
const created = []
const used = new Set()
for (const [ti, offset] of plan) {
  const tutor = tutors[ti]
  const own = activeSlots.filter(s => String(s.tutorId) === String(tutor._id) && activeIds.has(String(s.studentId)) && !used.has(String(s.studentId)))
  const slot = own.find(s => withLessons.has(String(s.studentId))) || own[0]
    || [...mainSlot.values()].find(s => !used.has(String(s.studentId)))
  used.add(String(slot.studentId))
  const start = base + offset
  const d = new Date(`${today}T00:00:00Z`)
  if (start < 0) d.setUTCDate(d.getUTCDate() - 1)
  const demoSlot = await ClassSlot.create({
    studentId: slot.studentId, tutorId: tutor._id, track: slot.track, dayOfWeek: shiftDay.getUTCDay(),
    startTime: hhmm(start), durationMinutes: 30, timezone: 'Asia/Karachi', meetLink: DEMO_LINK(), active: true,
  })
  const session = await ClassSession.create({
    slotId: demoSlot._id, studentId: slot.studentId, tutorId: tutor._id, date: d,
    scheduledStart: hhmm(start), scheduledEnd: hhmm(start + 30), status: 'scheduled',
  })
  const student = await Student.findById(slot.studentId).lean()
  const token = tokenFromRollNo(student.rollNo) || undefined
  await StudentClassLink.findOneAndUpdate({ student: student._id },
    { $setOnInsert: { student: student._id, studentName: student.name, rollNo: student.rollNo || '', url: slot.meetLink || DEMO_LINK(), ...(token ? { token } : {}) } },
    { upsert: true })
  const link = await StudentClassLink.findOne({ student: student._id }).lean()
  created.push({ tutor: tutor.name, tutorEmail: tutor.email, student: student.name, at: hhmm(start), session: String(session._id), link: `/my-class/${link.token}`, studentId: student._id })
}

// Student logins for the first two classes' students.
const studentUsers = (await usersWithRole('student')).slice(0, 2)
for (const [i, u] of studentUsers.entries()) {
  await User.updateMany({ linkedStudentId: created[i].studentId, _id: { $ne: u._id } }, { $unset: { linkedStudentId: 1 } })
  await User.updateOne({ _id: u._id }, { linkedStudentId: created[i].studentId })
  created[i].studentLogin = u.email
}

console.log(`7. Classes around now (PKT ${hhmm(nowMin)}):`)
for (const c of created) console.log(`   ${c.at}  ${c.tutor} (${c.tutorEmail}) → ${c.student}   student page ${c.link}${c.studentLogin ? `   student login ${c.studentLogin}` : ''}`)
console.log('\nPassword for every demo account: Demo@123')
await mongoose.disconnect()
