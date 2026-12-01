// Manual Fee Management — a yearly per-student grid of fee status, decoupled
// from the payment gateway (bank transfers / cash / mixed modes are recorded by
// hand). One FeePayment can be allocated across many months and many students
// (family relations), and can optionally wrap an existing gateway Payment.
import StudentFeeRecord from '../models/StudentFeeRecord.js'
import FeePayment from '../models/FeePayment.js'
import Student from '../models/Student.js'
import Family from '../models/Family.js'
import Payment from '../models/Payment.js'
// Imported for its side effect: registers the User model so `recordedBy` populates.
import '../models/User.js'
import { logActivity } from '../utils/activityLogger.js'
import {
  AUTO_BILL_FROM, monthlyFee, karachiToday, dueDayOf, dueDateIn, isMonthDue, isoDate, dueStateOf, dayNumber,
} from '../utils/feeDue.js'
import { collectDues, totalsByCurrency, duesSummary } from '../services/feeDues.js'
import { getReminderSettings, sendDayBeforeReminder, sendDailyDigest } from '../services/feeReminders.js'
import { isOnLeaveOn } from '../utils/studentLeave.js'

const FEE_PAYMENT_METHODS = FeePayment.schema.path('method').enumValues

function computeStatus(rec) {
  if (rec.status === 'waived') return 'waived'
  if (!rec.amountPaid || rec.amountPaid <= 0) return 'pending'
  if (rec.amount > 0 && rec.amountPaid < rec.amount) return 'partial'
  return 'received'
}

const clampMonth = (m) => Math.min(12, Math.max(1, parseInt(m, 10)))

// monthlyFee (billing.amount in the billing currency, falling back to the rupee
// billing.fee) and AUTO_BILL_FROM live in utils/feeDue.js, shared with the dues
// list, the dashboards and the reminder job.
const AUTO_BILL_KEY = AUTO_BILL_FROM.year * 12 + (AUTO_BILL_FROM.month - 1)

// GET /portal/fees/grid — per-student fee grid scoped to a time period
// (a single month, a calendar quarter, or a whole year within `year`).
export async function getFeeGrid(req, res) {
  try {
    const year = parseInt(req.query.year, 10) || new Date().getFullYear()
    const { familyId, studentId, search, studentStatus } = req.query
    // Period window inside the year (fromMonth..toMonth). Defaults to the whole year.
    const fromMonth = Math.min(12, Math.max(1, parseInt(req.query.fromMonth, 10) || 1))
    const toMonth = Math.max(fromMonth, Math.min(12, Math.max(1, parseInt(req.query.toMonth, 10) || 12)))
    // limit=all → no pagination (every matching student). Numeric limits clamp to 500.
    const showAll = req.query.limit === 'all'
    const limit = showAll ? 0 : Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 25))
    const page = showAll ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1)

    const filter = {}
    if (studentId) filter._id = studentId
    if (familyId) filter.familyId = familyId
    // Enrollment status filter. 'active' = present students (active + pending),
    // 'leave' = on-leave only, 'all' = everyone except left, 'left' = left only.
    // A leave booked ahead (e.g. all of December) doesn't take the student off
    // the Active list before it starts: On Leave means on leave today.
    const leaveToday = async () => (await Student.find({ status: 'leave' }).select('status leaveStartDate leaveEndDate').lean())
      .filter(s => isOnLeaveOn(s, karachiToday().iso)).map(s => s._id)
    if (studentStatus === 'left') filter.status = 'left'
    else if (studentStatus === 'leave') filter.$and = [{ _id: { $in: await leaveToday() } }]
    else if (studentStatus === 'active') filter.$and = [{ status: { $in: ['active', 'pending', 'leave'] } }, { _id: { $nin: await leaveToday() } }]
    else filter.status = { $ne: 'left' } // 'all' (and any fallback)
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      filter.$or = [{ name: rx }, { rollNo: rx }]
    }

    // Per-billing-cycle counts across the current filter (before the cycle selection is
    // applied) so the cycle picker can show a stable breakdown. Unset/empty → 'monthly'
    // (the schema default).
    const cycleAgg = await Student.aggregate([{ $match: filter }, { $group: { _id: '$billing.cycle', n: { $sum: 1 } } }])
    const cycleCounts = {}
    for (const g of cycleAgg) { const key = g._id || 'monthly'; cycleCounts[key] = (cycleCounts[key] || 0) + g.n }

    // Scope to a specific billing cycle if requested (monthly also matches unset records).
    const cycle = req.query.cycle
    if (cycle === 'monthly') filter['billing.cycle'] = { $in: ['monthly', '', null] }
    else if (cycle) filter['billing.cycle'] = cycle

    // Fetch every matching student once (light projection). Summary KPIs are computed
    // across the whole filtered set so they stay accurate regardless of pagination;
    // the visible page is a slice of this list.
    const allStudents = await Student.find(filter)
      .select('name rollNo status familyId billing.fee billing.amount billing.currency billing.cycle billing.dueDay joiningDate createdAt leaveStartDate leaveEndDate')
      .populate('familyId', 'familyCode primaryGuardian')
      // Group family members next to each other (incl. on-leave siblings), then
      // alphabetical within the family. familyId null (solo students) sorts first.
      .sort({ familyId: 1, name: 1 })
      .lean()
    const total = allStudents.length
    const pageStudents = showAll ? allStudents : allStudents.slice((page - 1) * limit, (page - 1) * limit + limit)

    // Fee cells for the selected period only, across ALL matching students.
    const ids = allStudents.map(s => s._id)
    const cells = await StudentFeeRecord.find({ studentId: { $in: ids }, year, month: { $gte: fromMonth, $lte: toMonth } }).lean()
    const byStudent = {}
    for (const c of cells) {
      const k = c.studentId.toString()
      if (!byStudent[k]) byStudent[k] = {}
      byStudent[k][c.month] = {
        status: c.status, amount: c.amount, amountPaid: c.amountPaid,
        currency: c.currency, note: c.note, method: c.method, paidAt: c.paidAt,
      }
    }

    // Asia/Karachi "today" — the due boundary. Months after the current month don't
    // count towards due/receivable (nothing is owed yet for the future); past years
    // count all 12, future years count none.
    const kNow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    const nowYear = Number(kNow.slice(0, 4))
    const nowMonth = Number(kNow.slice(5, 7))
    const monthLimit = year < nowYear ? 12 : (year === nowYear ? nowMonth : 0)

    // First month (within `year`) a student can be auto-billed: nothing is owed before
    // they joined. joiningDate is stored as a date-only value (UTC midnight), so read it
    // in UTC to avoid a timezone shifting the month. Older records without joiningDate
    // fall back to createdAt; if both are missing, don't restrict (month 1).
    // Returns 13 for a student who joins in a later year (nothing billable this year).
    function joinMonthOf(s) {
      const jd = s.joiningDate || s.createdAt
      if (!jd) return 1
      const d = new Date(jd)
      if (isNaN(d.getTime())) return 1
      const jy = d.getUTCFullYear()
      if (jy < year) return 1
      if (jy > year) return 13
      return d.getUTCMonth() + 1
    }
    // ...and never before AUTO_BILL_FROM.
    const autoStartMonth = year < AUTO_BILL_FROM.year ? 13 : (year === AUTO_BILL_FROM.year ? AUTO_BILL_FROM.month : 1)
    const firstBillableMonth = (s) => Math.max(autoStartMonth, joinMonthOf(s))

    // Per-student figures for the selected period. Auto-fills months without a manual
    // record from the student's base fee (active students, months from joining up to today).
    // A month is due once its due date has passed: the student's due day
    // (billing.dueDay, else the day they joined) in that month. Before this the
    // whole current month counted as due from the 1st.
    const today = karachiToday()
    function computeStudent(s) {
      const studentCells = byStudent[s._id.toString()] || {}
      const baseFee = monthlyFee(s)
      const isActive = s.status !== 'left'
      const joinMonth = firstBillableMonth(s)
      const dueDay = dueDayOf(s)
      let periodDue = 0, periodCollected = 0, periodReceivable = 0
      const autoMonths = []
      const dueStates = {} // month → paid | waived | overdue | today | soon | upcoming | none
      const studentCur = s.billing?.currency || 'PKR'
      const byCur = {} // currency → { due, collected }
      const add = (cur, k, v) => { if (!v) return; const t = byCur[cur] || (byCur[cur] = { due: 0, collected: 0 }); t[k] += v }
      for (let m = fromMonth; m <= toMonth; m++) {
        const cell = studentCells[m]
        const withinDue = m <= monthLimit && isMonthDue(dueDay, year, m, today)
        const dueIso = isoDate(year, m, dueDateIn(dueDay, year, m))
        if (cell) {
          periodCollected += cell.amountPaid || 0 // money in counts even for advance months
          // Month amounts are in the student's billing currency (payments are
          // allocated that way); some older cells carry a stale 'PKR' label.
          add(studentCur, 'collected', cell.amountPaid || 0)
          dueStates[m] = dueStateOf({ amount: cell.amount || 0, paid: cell.amountPaid || 0, waived: cell.status === 'waived', dueIso, todayIso: today.iso })
          if (cell.status === 'waived') continue
          if (withinDue) {
            periodReceivable += cell.amount || 0
            periodDue += Math.max(0, (cell.amount || 0) - (cell.amountPaid || 0))
            add(studentCur, 'due', Math.max(0, (cell.amount || 0) - (cell.amountPaid || 0)))
          }
        } else if (isActive && baseFee > 0 && m >= joinMonth && isOnLeaveOn(s, dueIso, { openFrom: today.iso })) {
          // Due while on leave: not billed, shown as "On leave".
          dueStates[m] = 'leave'
        } else if (isActive && baseFee > 0 && m >= joinMonth) {
          dueStates[m] = dueStateOf({ amount: baseFee, paid: 0, dueIso, todayIso: today.iso })
          // No manual record and the month is on/after the joining month → auto-bill.
          if (withinDue) {
            periodReceivable += baseFee
            periodDue += baseFee
            add(studentCur, 'due', baseFee)
            autoMonths.push(m)
          }
        }
      }
      return { baseFee, studentCells, periodDue, periodCollected, periodReceivable, autoMonths, dueDay, dueStates, byCur }
    }

    // Summary across the entire filtered set (not just the page).
    let sumDue = 0, sumCollected = 0, sumReceivable = 0
    const sumByCur = {}
    for (const s of allStudents) {
      const c = computeStudent(s)
      sumDue += c.periodDue; sumCollected += c.periodCollected; sumReceivable += c.periodReceivable
      for (const [cur, t] of Object.entries(c.byCur)) {
        const o = sumByCur[cur] || (sumByCur[cur] = { currency: cur, due: 0, collected: 0 })
        o.due += t.due; o.collected += t.collected
      }
    }

    const records = pageStudents.map(s => {
      const c = computeStudent(s)
      return {
        _id: s._id,
        name: s.name,
        rollNo: s.rollNo,
        status: s.status,
        baseFee: c.baseFee,
        currency: s.billing?.currency || 'PKR',
        cycle: s.billing?.cycle || 'monthly', // unset → monthly (schema default)
        familyId: s.familyId?._id || null,
        familyCode: s.familyId?.familyCode || '',
        months: c.studentCells,
        autoMonths: c.autoMonths,
        dueDay: c.dueDay,
        dueStates: c.dueStates,
        dueTillDate: c.periodDue, // outstanding within the selected period
        leaveStartDate: s.leaveStartDate || null,
        leaveEndDate: s.leaveEndDate || null,
      }
    })

    res.json({
      year,
      records,
      total,
      page,
      pages: showAll ? 1 : Math.max(1, Math.ceil(total / limit)),
      summary: {
        students: total,
        collected: sumCollected,
        due: sumDue,
        receivable: sumReceivable,
        cycleCounts,
        // Totals above add amounts in different currencies together; these don't.
        byCurrency: Object.values(sumByCur).sort((a, b) => (b.due + b.collected) - (a.due + a.collected)),
        today: today.iso,
        fromMonth, toMonth, currentMonth: nowMonth, currentYear: nowYear,
      },
    })
  } catch (err) {
    console.error('Fee grid error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// PATCH /portal/fees/cell — set a single month's status/amount directly
export async function upsertFeeCell(req, res) {
  try {
    const { studentId, year, month, amount, amountPaid, status, note, currency } = req.body
    if (!studentId || !year || !month) return res.status(400).json({ error: 'studentId, year and month are required' })

    const student = await Student.findById(studentId).select('familyId billing.currency').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })

    // A new cell inherits the student's agreed billing currency. Without this it
    // fell back to the schema default (PKR), so a student priced in USD or GBP
    // on their student detail page got a month recorded in rupees — and since
    // totals are grouped per currency and never converted, the ledger then
    // showed the wrong figure to the student and to the office.
    // (bulkUpsertReceivables already does this; this path was the gap.)
    const rec = await StudentFeeRecord.findOne({ studentId, year, month: clampMonth(month) })
      || new StudentFeeRecord({
        studentId,
        year,
        month: clampMonth(month),
        familyId: student.familyId,
        currency: student.billing?.currency || 'PKR',
      })

    if (amount !== undefined) rec.amount = Math.max(0, Number(amount) || 0)
    if (amountPaid !== undefined) rec.amountPaid = Math.max(0, Number(amountPaid) || 0)
    if (currency !== undefined) rec.currency = currency
    if (note !== undefined) rec.note = note
    if (status !== undefined) {
      rec.status = status // explicit override (e.g. 'waived')
    } else {
      rec.status = computeStatus(rec)
    }
    if (rec.status === 'received' && !rec.paidAt) rec.paidAt = new Date()
    if (!rec.familyId) rec.familyId = student.familyId
    rec.recordedBy = req.userId

    await rec.save()
    res.json(rec)
  } catch (err) {
    console.error('Fee cell upsert error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// PATCH /portal/fees/receivables — set the expected (receivable) amount for a
// student across many months at once. Leaves amountPaid untouched; recomputing
// status keeps it in sync with the Yearly Grid (amount>0 & unpaid → pending).
export async function bulkUpsertReceivables(req, res) {
  try {
    const { studentId, year, months, amount, overwrite } = req.body
    if (!studentId || !year || !Array.isArray(months) || months.length === 0) {
      return res.status(400).json({ error: 'studentId, year and months[] are required' })
    }
    const amt = Math.max(0, Number(amount) || 0)
    const student = await Student.findById(studentId).select('familyId billing.currency').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })

    for (const rawMonth of months) {
      const month = clampMonth(rawMonth)
      let rec = await StudentFeeRecord.findOne({ studentId, year, month })
      if (!rec) {
        rec = new StudentFeeRecord({ studentId, year, month, familyId: student.familyId, currency: student.billing?.currency || 'PKR' })
      } else if (!overwrite && rec.amount > 0) {
        continue // don't clobber an existing receivable unless explicitly told to
      }
      rec.amount = amt
      if (rec.status !== 'waived') rec.status = computeStatus(rec)
      if (!rec.familyId) rec.familyId = student.familyId
      rec.recordedBy = req.userId
      await rec.save()
    }
    res.json({ ok: true, months: months.length })
  } catch (err) {
    console.error('Bulk receivables error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// POST /portal/fees/reset — undo manual edits to a student's months and rebuild
// them from the Payments Log. Body: { studentId, year, months: [1-12] }.
// For each month, the amount paid is re-added from the payments still in the
// log, the expected fee goes back to the monthly fee, and any manual status,
// waiver or note is cleared. A month with no payments goes back to being
// billed automatically (its cell is removed).
export async function resetFeeMonths(req, res) {
  try {
    const { studentId, year, months } = req.body
    if (!studentId || !year || !Array.isArray(months) || months.length === 0) {
      return res.status(400).json({ error: 'studentId, year and months[] are required' })
    }
    const student = await Student.findById(studentId).select('name familyId billing').lean()
    if (!student) return res.status(404).json({ error: 'Student not found' })
    const y = parseInt(year, 10)
    const monthList = [...new Set(months.map(clampMonth))]
    const isMine = (a, month) => String(a.studentId) === String(studentId) && a.year === y && a.month === month

    const payments = await FeePayment.find({ allocations: { $elemMatch: { studentId, year: y, month: { $in: monthList } } } })
      .sort({ paidAt: 1 }).lean()
    let reset = 0
    for (const month of monthList) {
      const mine = payments.filter(p => p.allocations.some(a => isMine(a, month)))
      const paid = mine.reduce((sum, p) => sum + p.allocations
        .filter(a => isMine(a, month)).reduce((t, a) => t + (a.amount || 0), 0), 0)
      const rec = await StudentFeeRecord.findOne({ studentId, year: y, month })
      if (!mine.length) {
        if (rec) { await StudentFeeRecord.deleteOne({ _id: rec._id }); reset++ }
        continue
      }
      const cell = rec || new StudentFeeRecord({ studentId, year: y, month, familyId: student.familyId })
      const last = mine[mine.length - 1]
      cell.amount = monthlyFee(student)
      cell.amountPaid = paid
      cell.currency = student.billing?.currency || last.currency
      cell.payments = mine.map(p => p._id)
      cell.method = last.method
      cell.paidAt = last.paidAt
      cell.note = ''
      cell.status = 'pending' // drop a manual override or waiver, then recompute
      cell.status = computeStatus(cell)
      cell.recordedBy = req.userId
      await cell.save()
      reset++
    }

    await logActivity({
      level: 'warning', category: 'finance', action: 'fee_months_reset',
      message: `Fee months reset for ${student.name}: ${monthList.join(', ')}/${y}`,
      req, meta: { studentId, year: y, months: monthList },
    })
    res.json({ ok: true, reset })
  } catch (err) {
    console.error('Reset fee months error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// POST /portal/fees/reassess { year?, studentId?, apply? } — bring saved
// month cells back in line with each student's record (client's request,
// 2026-11-12: after an admin edits a student's billed amount or currency, the
// fee pages should show it). Without `apply` it only previews.
//   - currency: every saved month takes the student's billing currency. Month
//     amounts are entered in that currency (payments are allocated that way),
//     so a different label is stale — many older cells say PKR for a USD fee.
//   - amount: a month nothing has been paid against takes the current billed
//     amount. Months with money in keep their fee (changing it would make a
//     settled month owe the difference), and so do waived months and months
//     set to 0 by hand (nothing billed).
// Months without a saved cell already follow the student record.
export async function reassessFeeCurrencies(req, res) {
  try {
    const { studentId, apply } = req.body || {}
    const year = req.body?.year ? parseInt(req.body.year, 10) : null
    const sFilter = studentId ? { _id: studentId } : {}
    const students = await Student.find(sFilter).select('name rollNo status billing').lean()
    const byId = new Map(students.map(s => [String(s._id), s]))
    const cFilter = { studentId: { $in: students.map(s => s._id) } }
    if (year) cFilter.year = year
    const cells = await StudentFeeRecord.find(cFilter).sort({ year: 1, month: 1 }).lean()

    const changes = []
    for (const c of cells) {
      const s = byId.get(String(c.studentId))
      if (!s) continue
      const currency = s.billing?.currency || 'PKR'
      const fee = monthlyFee(s)
      const set = {}
      if ((c.currency || 'PKR') !== currency) set.currency = currency
      const untouched = !(c.amountPaid > 0) && c.status !== 'waived' && c.amount > 0
      if (untouched && fee > 0 && c.amount !== fee) set.amount = fee
      if (!Object.keys(set).length) continue
      changes.push({
        _id: c._id, studentId: s._id, name: s.name, rollNo: s.rollNo || '', year: c.year, month: c.month,
        paid: c.amountPaid || 0,
        from: { amount: c.amount || 0, currency: c.currency || 'PKR' },
        to: { amount: set.amount ?? (c.amount || 0), currency: set.currency || c.currency || 'PKR' },
        set,
      })
    }

    if (apply && changes.length) {
      await StudentFeeRecord.bulkWrite(changes.map(ch => ({ updateOne: { filter: { _id: ch._id }, update: { $set: ch.set } } })))
      await logActivity({
        level: 'warning', category: 'finance', action: 'fee_currencies_reassessed',
        message: `Fee months reassessed against student records: ${changes.length} month(s)${year ? ` in ${year}` : ''}`,
        req,
        // What each month was before, so a mistake can be put back by hand.
        meta: { year, studentId: studentId || null, before: changes.slice(0, 500).map(ch => ({ id: ch._id, ...ch.from })) },
      })
    }
    res.json({
      applied: !!apply,
      count: changes.length,
      students: new Set(changes.map(ch => String(ch.studentId))).size,
      changes: changes.map(({ set, ...ch }) => ch),
    })
  } catch (err) {
    console.error('Reassess fee currencies error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// Apply a FeePayment's allocations to the corresponding month cells
// Allocation amounts are in each student's billing currency (a family can send
// one PKR transfer that covers $45 + $40), so a new month cell takes the
// student's monthly fee and currency, not the payment's. Without the fee a
// new cell had amount 0: a part payment read as fully received, and after the
// payment was deleted the empty cell stopped the month being billed at all.
async function applyAllocations(payment, userId) {
  for (const alloc of payment.allocations) {
    const student = await Student.findById(alloc.studentId).select('familyId billing').lean()
    const month = clampMonth(alloc.month)
    let rec = await StudentFeeRecord.findOne({ studentId: alloc.studentId, year: alloc.year, month })
    if (!rec) {
      rec = new StudentFeeRecord({
        studentId: alloc.studentId, year: alloc.year, month, familyId: student?.familyId,
        amount: monthlyFee(student), currency: student?.billing?.currency || payment.currency,
      })
    }
    rec.amountPaid = Math.max(0, (rec.amountPaid || 0) + (alloc.amount || 0))
    rec.method = payment.method
    rec.paidAt = payment.paidAt
    rec.recordedBy = userId
    if (!rec.payments) rec.payments = []
    rec.payments.push(payment._id)
    if (!rec.familyId) rec.familyId = student?.familyId
    rec.status = computeStatus(rec)
    await rec.save()
  }
}

// POST /portal/fees/payments — record a manual payment across months/students
export async function createFeePayment(req, res) {
  try {
    const { amount, currency, method, reference, payerName, familyId, paidAt, linkedPaymentId, allocations, note } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'A positive amount is required' })
    if (!Array.isArray(allocations) || allocations.length === 0) return res.status(400).json({ error: 'At least one allocation (student + month) is required' })

    const cleanAllocations = allocations
      .filter(a => a.studentId && a.month && a.year)
      .map(a => ({ studentId: a.studentId, year: parseInt(a.year, 10), month: clampMonth(a.month), amount: Math.max(0, Number(a.amount) || 0) }))
    if (cleanAllocations.length === 0) return res.status(400).json({ error: 'Allocations must include studentId, month and year' })

    // Prevent double-linking a gateway payment
    if (linkedPaymentId) {
      const existing = await FeePayment.findOne({ linkedPaymentId }).lean()
      if (existing) return res.status(400).json({ error: 'This gateway payment is already linked to a fee record' })
    }

    const payment = await FeePayment.create({
      amount: Number(amount),
      currency: currency || 'PKR',
      method: method || 'bank_transfer',
      reference: reference || '',
      payerName: payerName || '',
      familyId: familyId || undefined,
      paidAt: paidAt ? new Date(paidAt) : new Date(),
      linkedPaymentId: linkedPaymentId || undefined,
      allocations: cleanAllocations,
      note: note || '',
      recordedBy: req.userId,
    })

    await applyAllocations(payment, req.userId)

    await logActivity({
      level: 'info', category: 'finance', action: 'fee_payment_recorded',
      message: `Fee payment recorded: ${payment.currency} ${payment.amount} across ${cleanAllocations.length} month(s)`,
      req, meta: { feePaymentId: payment._id },
    })

    const populated = await FeePayment.findById(payment._id)
      .populate('allocations.studentId', 'name rollNo')
      .populate('familyId', 'familyCode')
      .lean()
    res.status(201).json(populated)
  } catch (err) {
    console.error('Create fee payment error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /portal/fees/payments — list recorded fee payments
export async function listFeePayments(req, res) {
  try {
    const { studentId, familyId, year, fromMonth, toMonth } = req.query
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25))

    const filter = {}
    if (familyId) filter.familyId = familyId
    // Scope to the selected period: a payment matches when it has an allocation in
    // this year (and month range, if given) — for the same student when filtered.
    const elem = {}
    if (year) {
      elem.year = parseInt(year, 10)
      const fm = Math.min(12, Math.max(1, parseInt(fromMonth, 10) || 1))
      const tm = Math.max(fm, Math.min(12, Math.max(1, parseInt(toMonth, 10) || 12)))
      elem.month = { $gte: fm, $lte: tm }
    }
    if (studentId) elem.studentId = studentId
    if (Object.keys(elem).length) filter.allocations = { $elemMatch: elem }

    // How many payments (and how much, per currency) came by each method in
    // this period, before the method filter, so the filter pills can show it.
    const byMethod = await FeePayment.aggregate([
      { $match: filter },
      { $group: { _id: { method: '$method', currency: '$currency' }, count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ])
    const methodCounts = {}
    for (const g of byMethod) {
      const m = (methodCounts[g._id.method] ||= { count: 0, totals: {} })
      m.count += g.count
      m.totals[g._id.currency || ''] = (m.totals[g._id.currency || ''] || 0) + g.amount
    }

    // ?method=website or ?method=wise,remitly — where the money came from
    const methods = String(req.query.method || '').split(',').map(m => m.trim()).filter(m => FEE_PAYMENT_METHODS.includes(m))
    if (methods.length) filter.method = { $in: methods }

    const total = await FeePayment.countDocuments(filter)
    const records = await FeePayment.find(filter)
      .populate('allocations.studentId', 'name rollNo')
      .populate('familyId', 'familyCode')
      .populate('recordedBy', 'displayName')
      .populate('linkedPaymentId', 'studentName amount gatewayTransactionId')
      .sort({ paidAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean()

    res.json({ records, total, page, pages: Math.max(1, Math.ceil(total / limit)), methodCounts })
  } catch (err) {
    console.error('List fee payments error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// Take a payment's allocations back out of its month cells (delete and edit).
// A cell that only existed because of this payment goes away, so the month is
// billed from the monthly fee again (unpaid) instead of reading "clear". A
// receivable set by hand, a note or a waiver keeps the cell.
async function rollbackAllocations(payment) {
  for (const alloc of payment.allocations) {
    const rec = await StudentFeeRecord.findOne({ studentId: alloc.studentId, year: alloc.year, month: clampMonth(alloc.month) })
    if (!rec) continue
    rec.amountPaid = Math.max(0, (rec.amountPaid || 0) - (alloc.amount || 0))
    rec.payments = (rec.payments || []).filter(p => p.toString() !== payment._id.toString())
    rec.status = computeStatus(rec)
    if (rec.status === 'pending') rec.paidAt = undefined
    const student = await Student.findById(alloc.studentId).select('billing').lean()
    const untouched = !rec.payments.length && !rec.amountPaid && rec.status !== 'waived' && !rec.note
      && (!rec.amount || rec.amount === monthlyFee(student))
    if (untouched) await StudentFeeRecord.deleteOne({ _id: rec._id })
    else await rec.save()
  }
}

// PATCH /portal/fees/payments/:id — correct a logged payment (amount, method,
// date, students, months...). Its old allocations come out of the month cells
// and the corrected ones go in, so every tab follows the edit.
export async function updateFeePayment(req, res) {
  try {
    const payment = await FeePayment.findById(req.params.id)
    if (!payment) return res.status(404).json({ error: 'Fee payment not found' })
    const { amount, currency, method, reference, payerName, paidAt, allocations, note } = req.body
    if (amount !== undefined && !(Number(amount) > 0)) return res.status(400).json({ error: 'A positive amount is required' })

    let cleanAllocations
    if (allocations !== undefined) {
      if (!Array.isArray(allocations)) return res.status(400).json({ error: 'allocations must be a list' })
      cleanAllocations = allocations
        .filter(a => a.studentId && a.month && a.year)
        .map(a => ({ studentId: a.studentId, year: parseInt(a.year, 10), month: clampMonth(a.month), amount: Math.max(0, Number(a.amount) || 0) }))
      if (cleanAllocations.length === 0) return res.status(400).json({ error: 'At least one allocation (student + month) is required' })
    }

    await rollbackAllocations(payment)
    if (amount !== undefined) payment.amount = Number(amount)
    if (currency) payment.currency = currency
    if (method) payment.method = method
    if (reference !== undefined) payment.reference = reference || ''
    if (payerName !== undefined) payment.payerName = payerName || ''
    if (note !== undefined) payment.note = note || ''
    if (paidAt) payment.paidAt = new Date(paidAt)
    if (cleanAllocations) payment.allocations = cleanAllocations
    await payment.save()
    await applyAllocations(payment, req.userId)

    await logActivity({
      level: 'warning', category: 'finance', action: 'fee_payment_updated',
      message: `Fee payment edited: ${payment.currency} ${payment.amount} across ${payment.allocations.length} month(s)`,
      req, meta: { feePaymentId: payment._id },
    })
    const populated = await FeePayment.findById(payment._id)
      .populate('allocations.studentId', 'name rollNo')
      .populate('familyId', 'familyCode')
      .lean()
    res.json(populated)
  } catch (err) {
    console.error('Update fee payment error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// DELETE /portal/fees/payments/:id — remove a payment and roll back its cells
export async function deleteFeePayment(req, res) {
  try {
    const payment = await FeePayment.findById(req.params.id)
    if (!payment) return res.status(404).json({ error: 'Fee payment not found' })

    await rollbackAllocations(payment)
    await FeePayment.deleteOne({ _id: payment._id })
    await logActivity({
      level: 'warning', category: 'finance', action: 'fee_payment_deleted',
      message: `Fee payment removed (${payment.currency} ${payment.amount})`,
      req, meta: { feePaymentId: payment._id },
    })
    res.json({ message: 'Fee payment removed and allocations rolled back' })
  } catch (err) {
    console.error('Delete fee payment error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /portal/fees/linkable-payments — completed gateway payments not yet linked
export async function listLinkablePayments(req, res) {
  try {
    const { search } = req.query
    const linked = await FeePayment.find({ linkedPaymentId: { $ne: null } }).distinct('linkedPaymentId')
    const filter = { status: 'completed', _id: { $nin: linked } }
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      filter.$or = [{ studentName: rx }, { studentEmail: rx }, { invoiceNo: rx }]
    }
    const records = await Payment.find(filter)
      .select('studentName studentEmail amount currency createdAt gatewayTransactionId invoiceNo student')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()
    res.json({ records })
  } catch (err) {
    console.error('List linkable payments error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ─── Student fee history (one student's complete ledger) ───

// "Today" in Asia/Karachi — the academy's billing clock, same boundary the grid uses.
function karachiNow() {
  const s = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  return { year: Number(s.slice(0, 4)), month: Number(s.slice(5, 7)) }
}

// Walks every month from the student's joining month up to the current month,
// merging saved StudentFeeRecord cells with the auto-billed base fee for months
// that were never recorded — the exact rule getFeeGrid applies, so the history
// can never disagree with the yearly grid. Returns null if the student is gone.
//
// Shared by the staff "Student History" tab and the student's own My Fees page.
async function buildStudentFeeHistory(studentId) {
  const student = await Student.findById(studentId)
    .select('name rollNo status familyId billing joiningDate createdAt')
    .populate('familyId', 'familyCode primaryGuardian')
    .lean()
  if (!student) return null

  const [cells, payments] = await Promise.all([
    StudentFeeRecord.find({ studentId }).lean(),
    FeePayment.find({ 'allocations.studentId': studentId })
      .populate('recordedBy', 'displayName')
      .populate('familyId', 'familyCode')
      .populate('linkedPaymentId', 'studentName amount currency gatewayTransactionId invoiceNo')
      .sort({ paidAt: -1 })
      .lean(),
  ])

  const now = karachiNow()
  const today = karachiToday()
  const dueDay = dueDayOf(student)
  const dueIsoOf = (y, m) => isoDate(y, m, dueDateIn(dueDay, y, m))
  const baseFee = monthlyFee(student)
  const currency = student.billing?.currency || 'PKR'
  const autoBillable = student.status !== 'left' && baseFee > 0

  // Window start: the joining month, or the earliest recorded cell if that's older.
  const jd = student.joiningDate || student.createdAt
  const j = jd ? new Date(jd) : null
  let startYear = j && !isNaN(j.getTime()) ? j.getUTCFullYear() : now.year
  let startMonth = j && !isNaN(j.getTime()) ? j.getUTCMonth() + 1 : 1
  for (const c of cells) {
    if (c.year < startYear || (c.year === startYear && c.month < startMonth)) {
      startYear = c.year; startMonth = c.month
    }
  }
  // Window end: the current month, or a later month already paid in advance.
  let endYear = now.year, endMonth = now.month
  for (const c of cells) {
    if (c.year > endYear || (c.year === endYear && c.month > endMonth)) {
      endYear = c.year; endMonth = c.month
    }
  }

  const cellMap = new Map(cells.map(c => [`${c.year}-${c.month}`, c]))

  // Payments that touched a given month, with the slice allocated to this student.
  const paymentsForMonth = (year, month) => payments
    .filter(p => (p.allocations || []).some(a =>
      String(a.studentId) === String(studentId) && a.year === year && a.month === month))
    .map(p => ({
      _id: p._id,
      amount: (p.allocations || [])
        .filter(a => String(a.studentId) === String(studentId) && a.year === year && a.month === month)
        .reduce((sum, a) => sum + (a.amount || 0), 0),
      currency: p.currency,
      method: p.method,
      reference: p.reference || '',
      payerName: p.payerName || '',
      paidAt: p.paidAt,
    }))

  const months = []
  let y = startYear, m = startMonth
  let guard = 0
  while ((y < endYear || (y === endYear && m <= endMonth)) && guard++ < 600) {
    const cell = cellMap.get(`${y}-${m}`)
    const isDueYet = isMonthDue(dueDay, y, m, today)
    if (cell) {
      months.push({
        year: y, month: m,
        amount: cell.amount || 0,
        amountPaid: cell.amountPaid || 0,
        currency, // the student's billing currency, not the cell's stale label
        status: cell.status,
        method: cell.method || '',
        note: cell.note || '',
        paidAt: cell.paidAt || null,
        dueDate: dueIsoOf(y, m),
        dueState: dueStateOf({ amount: cell.amount || 0, paid: cell.amountPaid || 0, waived: cell.status === 'waived', dueIso: dueIsoOf(y, m), todayIso: today.iso }),
        auto: false,
        payments: paymentsForMonth(y, m),
      })
    } else if ((isDueYet || (y === now.year && m === now.month)) && autoBillable && y * 12 + (m - 1) >= AUTO_BILL_KEY) {
      // The current month shows before its due date too (as upcoming), so the
      // family sees what is coming; it isn't counted as due until the date.
      // No manual record, on/after joining and AUTO_BILL_FROM → auto-billed as pending.
      months.push({
        year: y, month: m,
        amount: baseFee,
        amountPaid: 0,
        currency,
        status: 'pending',
        method: '', note: '', paidAt: null,
        dueDate: dueIsoOf(y, m),
        dueState: dueStateOf({ amount: baseFee, paid: 0, dueIso: dueIsoOf(y, m), todayIso: today.iso }),
        auto: true,
        payments: [],
      })
    }
    m += 1
    if (m > 12) { m = 1; y += 1 }
  }

  months.sort((a, b) => (b.year - a.year) || (b.month - a.month))

  // Months read in the student's billing currency (see above); totals are
  // still grouped per currency and never summed across.
  const byCurrency = new Map()
  for (const r of months) {
    if (r.status === 'waived') continue
    if (r.auto && (r.dueState === 'upcoming' || r.dueState === 'soon')) continue
    const c = r.currency || currency
    const t = byCurrency.get(c) || { currency: c, billed: 0, paid: 0, due: 0 }
    t.billed += r.amount || 0
    t.paid += r.amountPaid || 0
    t.due += Math.max(0, (r.amount || 0) - (r.amountPaid || 0))
    byCurrency.set(c, t)
  }
  const totalsByCurrency = [...byCurrency.values()]
    .filter(t => t.billed || t.paid || t.due)
    .sort((a, b) => (a.currency === currency ? -1 : b.currency === currency ? 1 : 0))
  // Headline figures = the student's own billing currency (falls back to the first
  // currency present when nothing was ever recorded in it).
  const totals = totalsByCurrency.find(t => t.currency === currency)
    || totalsByCurrency[0]
    || { currency, billed: 0, paid: 0, due: 0 }

  const currentMonth = months.find(r => r.year === now.year && r.month === now.month) || null

  return {
    student: {
      _id: student._id,
      name: student.name,
      rollNo: student.rollNo,
      status: student.status,
      baseFee,
      // `baseFee` is the billed amount in `currency` (see monthlyFee), so the
      // ledger and the family's own My Fees page read in the currency they pay.
      billedAmount: student.billing?.amount || 0,
      currency,
      cycle: student.billing?.cycle || 'monthly',
      dueDay,
      familyCode: student.familyId?.familyCode || '',
    },
    months,
    payments: payments.map(p => ({
      _id: p._id,
      amount: p.amount,
      allocatedToStudent: (p.allocations || [])
        .filter(a => String(a.studentId) === String(studentId))
        .reduce((sum, a) => sum + (a.amount || 0), 0),
      currency: p.currency,
      method: p.method,
      reference: p.reference || '',
      payerName: p.payerName || '',
      note: p.note || '',
      paidAt: p.paidAt,
      familyCode: p.familyId?.familyCode || '',
      recordedBy: p.recordedBy?.displayName || '',
      gatewayRef: p.linkedPaymentId?.gatewayTransactionId || '',
      months: (p.allocations || [])
        .filter(a => String(a.studentId) === String(studentId))
        .map(a => ({ year: a.year, month: a.month, amount: a.amount || 0 })),
    })),
    totals,
    totalsByCurrency,
    current: currentMonth,
    now,
  }
}

// GET /portal/fees/student/:studentId/history — staff view (fee.read).
export async function getStudentFeeHistory(req, res) {
  try {
    const data = await buildStudentFeeHistory(req.params.studentId)
    if (!data) return res.status(404).json({ error: 'Student not found' })
    res.json(data)
  } catch (err) {
    console.error('Student fee history error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /portal/fees/my — the logged-in student's own ledger. Deliberately NOT
// gated by fee.read (students hold no finance permissions); the account's
// linkedStudentId IS the authorization, so no id can be passed in.
export async function getMyFees(req, res) {
  try {
    if (!req.user.linkedStudentId) {
      return res.status(403).json({ error: 'Your account is not linked to a student record' })
    }
    const data = await buildStudentFeeHistory(req.user.linkedStudentId)
    if (!data) return res.status(404).json({ error: 'Student not found' })
    res.json(data)
  } catch (err) {
    console.error('My fees error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// ─── Dues by day + reminders ───

// GET /portal/fees/dues?from=YYYY-MM-DD&to=YYYY-MM-DD — every student month
// whose due date falls in the window (paid ones too, for the colour hints),
// plus the unpaid months already past due before it. Totals per currency, and
// in PKR at the admin's conversion rates.
export async function getFeeDues(req, res) {
  try {
    const isIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '')
    const today = karachiToday()
    const fromIso = isIso(req.query.from) ? req.query.from : today.iso
    let toIso = isIso(req.query.to) ? req.query.to : fromIso
    if (toIso < fromIso) toIso = fromIso
    // A window longer than ~3 months is never a calendar view; keep it cheap.
    if (dayNumber(toIso) - dayNumber(fromIso) > 100) return res.status(400).json({ error: 'Pick a range of 100 days or less' })
    const { items, overdue } = await collectDues({ fromIso, toIso, includeOverdue: req.query.overdue !== '0' })
    const unpaid = items.filter(r => r.balance > 0 && r.state !== 'waived')
    const [due, paid, past] = await Promise.all([
      totalsByCurrency(unpaid), totalsByCurrency(items, 'paid'), totalsByCurrency(overdue),
    ])
    res.json({ today: today.iso, from: fromIso, to: toIso, items, overdue, totals: { due, paid, overdue: past } })
  } catch (err) {
    console.error('Fee dues error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// GET /portal/fees/dues/summary — dashboard card: due today, overdue, next 7 days.
export async function getFeeDuesSummary(req, res) {
  try {
    const days = Math.min(31, Math.max(1, parseInt(req.query.days, 10) || 7))
    res.json(await duesSummary({ days }))
  } catch (err) {
    console.error('Fee dues summary error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

const REMINDER_FIELDS = ['dayBefore', 'dailyDigest', 'notifyStudents', 'sendHour', 'recipientRoles']

// GET /portal/fees/reminders/settings
export async function getFeeReminderSettings(_req, res) {
  try {
    res.json(await getReminderSettings())
  } catch (err) {
    console.error('Fee reminder settings error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// PUT /portal/fees/reminders/settings
export async function updateFeeReminderSettings(req, res) {
  try {
    const s = await getReminderSettings()
    for (const f of REMINDER_FIELDS) {
      if (req.body[f] === undefined) continue
      if (f === 'sendHour') s.sendHour = Math.min(23, Math.max(0, parseInt(req.body.sendHour, 10) || 0))
      else if (f === 'recipientRoles') {
        const roles = Array.isArray(req.body.recipientRoles) ? req.body.recipientRoles.filter(r => typeof r === 'string' && r) : []
        if (!roles.length) return res.status(400).json({ error: 'Pick at least one role to receive reminders' })
        s.recipientRoles = roles
      } else s[f] = !!req.body[f]
    }
    s.updatedBy = req.userId
    await s.save()
    res.json(s)
  } catch (err) {
    console.error('Update fee reminder settings error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}

// POST /portal/fees/reminders/send { kind: 'day_before' | 'digest' } — send now
export async function sendFeeReminderNow(req, res) {
  try {
    const kind = req.body?.kind
    if (kind === 'day_before') return res.json(await sendDayBeforeReminder())
    if (kind === 'digest') return res.json(await sendDailyDigest())
    res.status(400).json({ error: 'kind must be day_before or digest' })
  } catch (err) {
    console.error('Send fee reminder error:', err)
    res.status(500).json({ error: 'Server error' })
  }
}
