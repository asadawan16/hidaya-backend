// Permission catalog — single source of truth for RBAC
// Format: domain.action (flat strings, stored in Role.permissions arrays)

export const PERMISSIONS = {
  // Student management
  // student.pick — search/select students in pickers (logging lessons, assessments,
  // etc.) WITHOUT the full student directory, detail views, or org-wide counts.
  student: ['student.read', 'student.pick', 'student.create', 'student.update', 'student.delete', 'student.approve', 'student.feedback_admin', 'student.feedback_quality'],

  // Enrollment / admissions
  enrollment: ['enrollment.read', 'enrollment.create', 'enrollment.update'],

  // Tutor management
  // tutor.pick — search/select a tutor in pickers (logging lessons) WITHOUT the
  // Tutors directory tab or org-wide tutor counts.
  tutor: ['tutor.read', 'tutor.pick', 'tutor.create', 'tutor.update', 'tutor.delete'],

  // Assignments (tutor ↔ student)
  assignment: ['assignment.read', 'assignment.manage', 'assignment.request', 'assignment.approve'],

  // Lessons (daily + permanent)
  // lesson.log_only — RESTRICTION permission: holders may log lessons but the daily
  // lessons list on the Lessons page is hidden from them (a just-logged entry shows
  // briefly then blurs). Keeps tutors from browsing lessons there; they review
  // lessons via a student's Progress page instead. Opt-in per role — see
  // RESTRICTION_PERMISSIONS below.
  // lesson.settings — Phase 2: how classes open (dua, durood), revision pop-ups,
  // missed-class rules, holidays (the Lesson settings page).
  // lesson.plan — Dec 2026 feedback: set, change or reset a student's lesson
  // setup (subjects, ayahs/lines per lesson, where they continue from) and
  // approve a tutor's request to change the amount per lesson.
  lesson: ['lesson.read', 'lesson.log', 'lesson.approve', 'lesson.log_only', 'lesson.settings', 'lesson.plan'],

  // Letter-joining game (Phase 2 C1): learning.manage = the word bank;
  // learning.assign = send test links and see results (tutors: their own students).
  learning: ['learning.manage', 'learning.assign'],

  // Tutor hiring pipeline (Phase 2 D6): hiring.read = the Hiring board;
  // hiring.manage = move, edit, test logins, hire.
  hiring: ['hiring.read', 'hiring.manage'],

  // Assessments / exams
  assessment: ['assessment.read', 'assessment.create', 'assessment.template_manage'],

  // Scheduling / classes
  // schedule.session_status — edit a session's status/attendance to any valid enum
  // value (late, missed, on-time…). Broader than the super-admin reset-to-scheduled.
  // schedule.cover — give ONE class to another tutor (the regular tutor is away)
  // and see the Cover classes page + log. Dec 2026, client request.
  schedule: ['schedule.read', 'schedule.manage', 'schedule.session_status', 'schedule.cover'],

  // Payments
  // payment.contact — see the payer's phone and email on the Payments page (and
  // search by them). Super-admin only by default (client, 17 Dec 2026): staff
  // who handle payments see who paid and for what, never how to reach them.
  payment: ['payment.read', 'payment.create', 'payment.update', 'payment.contact'],

  // Payment links
  paymentLink: ['payment_link.read', 'payment_link.create', 'payment_link.delete', 'payment_link.send'],

  // Plans / pricing
  plan: ['plan.read', 'plan.update'],

  // Discount codes
  discountCode: ['discount_code.read', 'discount_code.create', 'discount_code.update', 'discount_code.delete'],

  // Finances & invoices
  finance: ['finance.read', 'finance.manage'],

  // Revenue analytics dashboard (org-wide income/expense overview — the
  // /portal/revenue page). Separate from finance.* so a role can hold the
  // invoices/salary Finance page without the org-wide revenue breakdown.
  revenue: ['revenue.read'],

  // Salary
  salary: ['salary.read', 'salary.manage'],

  // Staff / HR — management & support employees (non-tutor, non-student portal
  // users). staff.manage covers their HR profile (joining date, designation,
  // department) + base salary + salary increments; staff.read is view-only.
  staff: ['staff.read', 'staff.manage'],

  // Blogs
  blog: ['blog.read', 'blog.create', 'blog.update', 'blog.delete'],

  // Subscribers / newsletter
  subscriber: ['subscriber.read', 'subscriber.delete', 'subscriber.send'],

  // Notices & complaints
  notice: ['notice.read', 'notice.create', 'notice.manage'],
  complaint: ['complaint.read', 'complaint.create', 'complaint.update', 'complaint.delete'],

  // Certificates
  certificate: ['certificate.read', 'certificate.submit', 'certificate.approve'],

  // Reports
  report: ['report.read', 'report.generate'],

  // Live board
  liveboard: ['liveboard.view'],

  // Video classroom (only shown when paid for — config/classroom.js).
  //   classroom.monitor  Live Classroom board, alerts, class reports and transcripts
  //   classroom.listen   join any class unseen to listen in (quality audit) — no
  //                      permission from the tutor, who never sees the listener;
  //                      also "Join" a class visibly. Needs classroom.monitor too.
  //   classroom.manage   classroom settings (rollout, thresholds, AI switches)
  classroom: ['classroom.monitor', 'classroom.listen', 'classroom.manage'],

  // Chat
  chat: ['chat.use'],

  // System logs
  log: ['log.read', 'log.delete'],

  // DB export
  export: ['export.read', 'export.download'],

  // User management (portal)
  user: ['user.read', 'user.create', 'user.update', 'user.delete'],

  // Role management (portal)
  role: ['role.read', 'role.create', 'role.update', 'role.delete'],

  // MFA management
  mfa: ['mfa.enroll', 'mfa.revoke'],

  // Family management
  family: ['family.read', 'family.create', 'family.update', 'family.delete'],

  // WhatsApp. whatsapp.manage connects/disconnects the academy's WhatsApp
  // Business number and runs /portal/whatsapp — super-admin only by default.
  // whatsapp.reminder is the tutor's one-tap class reminder (Schedule → Sessions
  // and the class-time popup). It is granted PER PERSON from the WhatsApp page,
  // never by a default role — see USER_GRANTABLE_PERMISSIONS below.
  // whatsapp.send is legacy: it gated the old wa.me link tab on Notices, which
  // the real reminder replaced. Kept so existing role documents stay valid.
  // WhatsApp Chats (/portal/whatsapp-chats) has four levels, set per person on
  // the WhatsApp page → Team access (utils/whatsappAccess.js):
  //   whatsapp.chat_own           a tutor's OWN students' chats only
  //   whatsapp.chat               every chat
  //   whatsapp.chat + .inbox      the full inbox
  // The first two are the staff view: the contact's number is never sent and
  // messages about fees are hidden. whatsapp.inbox lifts both limits (numbers,
  // fee messages, templates, photos/documents) — only together with whatsapp.chat.
  whatsapp: ['whatsapp.send', 'whatsapp.manage', 'whatsapp.reminder', 'whatsapp.chat', 'whatsapp.chat_own', 'whatsapp.inbox'],

  // Expense management
  expense: ['expense.read', 'expense.manage'],

  // Badges
  badge: ['badge.read', 'badge.submit', 'badge.approve'],

  // Awards
  award: ['award.read', 'award.manage'],

  // Advances / loans. Held by tutors AND management/support staff — each has its
  // own ledger, and repayments are deducted from whichever salary sheet applies.
  // advance.request lets a person file their own request (the My Advances page).
  advance: ['advance.read', 'advance.manage', 'advance.request'],

  // Leave management
  leave: ['leave.read', 'leave.request', 'leave.review'],

  // Student education progress (read-only aggregated view; NOT the student's own /my-progress)
  studentProgress: ['student_progress.read'],

  // Manual fee management (yearly grid, mark months received/pending, link payments)
  // fee.receivables — gates the Receivables tab + the summary KPI cards on the Fee
  // Management page (super-admin only by default).
  // fee.tracker — the Fee Tracker page (/portal/fee-tracker): the monthly
  // fee-chasing list (link sent / received / ignore) and its receipts.
  // Super-admin only by default, like fee.receivables.
  fee: ['fee.read', 'fee.manage', 'fee.receivables', 'fee.tracker'],

  // pulse.view — Academy Pulse (/portal/pulse): the owner's command centre —
  // live classes, today's shift, what is waiting on someone, money, the AI
  // briefing. Super-admin only by default (the owner); give it to others from Roles.
  pulse: ['pulse.view'],

  // Demo trial classes (tracking + statuses)
  demo: ['demo.read', 'demo.manage'],

  // Public class links page (/class-links) — the shareable meeting-link board.
  // Super-admin only by default (see the admin exclusion list below); publishing
  // a link exposes a join URL to anyone the page is forwarded to.
  classLink: ['class_link.read', 'class_link.manage'],

  // Bulk "Data Export" — every portal collection as CSV in one ZIP (the
  // disaster-recovery backup, /portal/data-export) plus its weekly reminder.
  // Super-admin only by default: the file holds every student, salary and fee.
  dataExport: ['data.export'],

  // English Coach (/portal/english-coach) — spoken role-play practice with an AI
  // character, then a scorecard. coach.practice takes tests and sees your own
  // results; coach.review sees everyone's, the team overview, and adds a human
  // mark + feedback to a test; coach.manage edits the settings and deletes tests.
  // coach.manager unlocks the manager-only scenarios (enrolment call, parent
  // complaint, feedback to a tutor) — tutors never see those.
  coach: ['coach.practice', 'coach.review', 'coach.manage', 'coach.manager'],

  // Tasks board (Kanban / list / calendar / timeline) + weekly/monthly goals.
  // With none of these, a person sees only the tasks assigned to them, created
  // by them, or that they were @mentioned in — and works the ones assigned to
  // them (status, checklist ticks, waiting, comments). They can't create tasks.
  // task.create — create tasks and assign them to anyone (staff, tutors,
  // students); edit and delete the tasks they created. Only the creator (or a
  // task.manage holder) edits a task — its assignees move it along and comment.
  // task.manage — see EVERY task, and edit, reassign or delete any of them;
  // change many at once, goals, shared saved views. Includes task.create.
  // task.leads — link tasks to leads (from a task, or from the Leads page).
  // (task.read, "see every task", was retired on 13 Nov 2026: it had been
  // ticked on tutor and student roles as if it meant "can use tasks".)
  task: ['task.create', 'task.manage', 'task.leads'],
}

export const ALL_PERMISSIONS = Object.values(PERMISSIONS).flat()

// Keys taken out of the catalog. A role still holding one is accepted, and the
// key is dropped the next time the role is saved (models/Role.js); nothing in
// the code reads them any more.
export const RETIRED_PERMISSIONS = ['task.read']

// "Restriction" permissions invert the usual grant model: their PRESENCE removes
// access rather than granting it (e.g. lesson.log_only hides the lessons list).
// They must be OPT-IN per role, so they are excluded from the all-powerful
// super_admin/admin defaults — otherwise a fresh seed would restrict them.
export const RESTRICTION_PERMISSIONS = ['lesson.log_only']

// Permissions handed to individual users (User.extraPermissions) on top of
// whatever their roles grant. Only these may be stored per user — the list is
// enforced on write AND when portalAuth builds the permission set, so a stray
// value in the database can never grant anything else. Only the super admin's
// role holds them by default (it holds everything); for everyone else the point
// is that each person is switched on deliberately.
export const USER_GRANTABLE_PERMISSIONS = ['whatsapp.reminder', 'whatsapp.chat', 'whatsapp.chat_own', 'whatsapp.inbox']

// Default role → permission mappings
export const DEFAULT_ROLE_PERMISSIONS = {
  super_admin: ALL_PERMISSIONS.filter(p => !RESTRICTION_PERMISSIONS.includes(p)),

  // Admin gets everything except role deletion, the super-admin-only Fee
  // receivables view/KPIs and Fee Tracker, and the public class-links board (and never the
  // opt-in restriction permissions). Of the per-person WhatsApp grants it keeps
  // the full inbox, which is the admin's by design; reminders and the
  // own-students level are for tutors.
  admin: ALL_PERMISSIONS.filter(p => !['role.delete', 'fee.receivables', 'fee.tracker', 'pulse.view', 'payment.contact', 'class_link.read', 'class_link.manage', 'data.export', 'whatsapp.manage', 'whatsapp.reminder', 'whatsapp.chat_own', ...RESTRICTION_PERMISSIONS].includes(p)),

  principal: [
    'student.read', 'student.approve', 'enrollment.read', 'enrollment.update',
    'tutor.read', 'assignment.read',
    'lesson.read', 'lesson.settings', 'lesson.plan', 'assessment.read',
    'learning.manage', 'learning.assign',
    'hiring.read', 'hiring.manage',
    'notice.read', 'notice.create', 'notice.manage',
    'complaint.read', 'complaint.create', 'complaint.update', 'complaint.delete',
    'report.read', 'report.generate',
    'liveboard.view', 'classroom.monitor', 'classroom.listen', 'chat.use',
    'schedule.read',
    'finance.read', 'finance.manage', 'revenue.read',
    'staff.read',
    // Full billing surface (matches the pre-split finance.read+manage access)
    'payment.read', 'payment.create', 'payment.update',
    'payment_link.read', 'payment_link.create', 'payment_link.send', 'payment_link.delete',
    'plan.read', 'plan.update',
    'discount_code.read', 'discount_code.create', 'discount_code.update', 'discount_code.delete',
    'family.read',
    'expense.read',
    'award.read',
    'advance.read', 'advance.request',
    'badge.read', 'badge.approve',
    'leave.read', 'leave.review',
    'student_progress.read',
    'demo.read', 'demo.manage',
    'coach.practice', 'coach.review', 'coach.manager',
    'task.create', // creates and assigns tasks; task.manage (see and edit every task) is admin's
  ],

  coordinator: [
    'student.read', 'student.create', 'student.update', 'student.approve',
    'enrollment.read', 'enrollment.update',
    'tutor.read', 'tutor.update',
    'assignment.read', 'assignment.manage',
    'lesson.read', 'assessment.read', 'learning.assign', 'hiring.read',
    'schedule.read', 'schedule.manage', 'schedule.cover',
    'notice.read', 'notice.create',
    'complaint.read', 'complaint.create',
    'report.read', 'report.generate',
    'liveboard.view', 'classroom.monitor', 'chat.use',
    'whatsapp.send',
    'finance.read', 'revenue.read',
    'staff.read',
    // Read-only billing surface (matches the pre-split finance.read access)
    'payment.read', 'payment_link.read', 'plan.read', 'discount_code.read',
    'family.read', 'family.create', 'family.update',
    'expense.read',
    'award.read',
    'badge.read',
    'advance.read', 'advance.request',
    'leave.read', 'leave.review',
    'student_progress.read',
    'demo.read', 'demo.manage',
    'coach.practice', 'coach.manager',
    'task.create', // creates and assigns tasks; task.manage (see and edit every task) is admin's
  ],

  qci: [
    'student.read', 'tutor.read',
    'assignment.read', 'assignment.request',
    'lesson.read', 'lesson.approve', 'lesson.plan', 'learning.assign', 'hiring.read',
    'assessment.read', 'assessment.create', 'assessment.template_manage',
    // QCI oversees the teaching schedule (manages tutors), so gets the full
    // session board + slot management, same surfaces as management roles.
    'schedule.read', 'schedule.manage', 'schedule.session_status', 'schedule.cover',
    'notice.read', 'notice.create',
    'complaint.read', 'complaint.create',
    'report.read',
    'certificate.read', 'certificate.approve',
    'badge.read', 'badge.approve',
    'liveboard.view', 'classroom.monitor', 'classroom.listen', 'chat.use',
    'leave.read', 'leave.review',
    'advance.read', 'advance.request',
    'student_progress.read', 'fee.read', 'fee.manage',
    'student.feedback_quality',
    'coach.practice', 'coach.review', 'coach.manager',
    'task.create', // creates and assigns tasks; task.manage (see and edit every task) is admin's
  ],

  qcm: [
    'student.read', 'tutor.read',
    'assignment.read', 'assignment.approve',
    'lesson.read', 'learning.assign',
    'assessment.read',
    'notice.read',
    'complaint.read',
    'badge.read', 'badge.approve',
    'report.read',
    'liveboard.view', 'classroom.monitor', 'classroom.listen', 'chat.use',
    'schedule.cover',
    'advance.read', 'advance.request',
    'student_progress.read', 'fee.read', 'fee.manage',
    'student.feedback_quality',
    'coach.practice', 'coach.review', 'coach.manager',
  ],

  tutor: [
    // Tutors select students/tutors to log lessons via `student.pick`/`tutor.pick`,
    // which grant the pickers WITHOUT the directories or counts (`*.read`).
    'student.pick', 'tutor.pick',
    'lesson.read', 'lesson.log', 'learning.assign',
    'assessment.read', 'assessment.create',
    'schedule.read',
    'notice.read',
    'complaint.read',
    'report.read',
    'certificate.read', 'certificate.submit',
    'badge.read', 'badge.submit',
    'chat.use',
    'whatsapp.send',
    'award.read',
    'advance.read', 'advance.request',
    'leave.read', 'leave.request',
    'student_progress.read',
    'coach.practice',
  ],

  student: [
    'schedule.read',
    'lesson.read',
    'assessment.read',
    'certificate.read',
    'badge.read',
    'assignment.request',
    'notice.read',
  ],
}
