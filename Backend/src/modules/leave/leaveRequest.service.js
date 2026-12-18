'use strict';

const { Op } = require('sequelize');
const db = require('../../models');
const { HttpError } = require('../../utils/errors');
const { employeeSearchWhere } = require('../../utils/employeeSearch');
const { isWorkingDay } = require('../../utils/workingDays');
const { datesBetween, addDays, dateOnly } = require('../../utils/dateRange');
const { getOrCreateBalance, resolveLeavePolicy } = require('./leaveBalance.service');
const { recordApprovalDecision } = require('../../utils/approvalHistory');
const { notifyUser, notifyApprovers } = require('../../utils/notifications');
const { withEmployeePhoto } = require('../../utils/employeePhoto');
const { getManagersForEmployee } = require('../../utils/managerScope');
const { notifyManagers } = require('../../utils/managerApprovals');
const { applySandwichOnApproval, reverseSandwichForLeave } = require('../payroll/sandwichRule');
const { queuePayrollRecalc } = require('../payroll/payrollEngine');
const { hasApprovedHalfDayLeave } = require('../../utils/halfDayLeave');

// Already-generated payroll months covering these dates get recalculated
// once the transaction commits (best-effort, see payrollEngine.js).
function recalcPayrollFor(request, extraDates, transaction) {
  const dates = [request.fromDate, request.toDate, ...extraDates].sort();
  queuePayrollRecalc({ employeeId: request.employeeId, fromDate: dates[0], toDate: dates[dates.length - 1], transaction });
}

const MANAGER_APPROVAL_INCLUDE = {
  model: db.LeaveRequestApproval,
  as: 'managerApprovals',
  include: [{ model: db.Employee, as: 'manager', attributes: ['id', 'name', 'employeeCode', 'userId', 'companyId'] }],
};

// companyId null is only ever passed for a manager's ?scope=reports list,
// where `employeeId` is already the exact (Group-bounded) set of their
// reports — possibly spread across several companies.
async function listLeaveRequests({ companyId, brandId, employeeId, status, search, limit, offset }) {
  const where = {};
  // Array form is how a manager's "my team's requests" scope is expressed
  // (see leaveRequest.routes.js's requireReadAccess) — unlike brandId's
  // array handling below, an empty array here must still filter to zero
  // rows (a manager with no direct reports), not fall through to no filter.
  if (Array.isArray(employeeId)) {
    where.employeeId = { [Op.in]: employeeId };
  } else if (employeeId) {
    where.employeeId = employeeId;
  }
  if (status) where.status = status;

  const employeeWhere = { ...(companyId ? { companyId } : {}), ...employeeSearchWhere(search) };
  if (Array.isArray(brandId)) {
    if (brandId.length > 0) employeeWhere.brandId = { [Op.in]: brandId };
  } else if (brandId) {
    employeeWhere.brandId = brandId;
  }

  const { rows, count } = await db.LeaveRequest.findAndCountAll({
    distinct: true,
    where,
    limit,
    offset,
    order: [['id', 'DESC']],
    include: [
      {
        model: db.Employee,
        as: 'employee',
        where: employeeWhere,
        attributes: ['id', 'employeeCode', 'name', 'photoUrl', 'companyId', 'brandId'],
        include: [
          { model: db.Company, as: 'company', attributes: ['id', 'name'] },
          { model: db.Brand, as: 'brand', attributes: ['id', 'name'] },
        ],
      },
      { model: db.LeaveType, as: 'leaveType' },
      {
        model: db.User,
        as: 'approverUser',
        attributes: ['id', 'email'],
        include: [{ model: db.Employee, as: 'employee', attributes: ['id', 'name'] }],
      },
      // Per-manager decision breakdown — lets both the Team Approvals list
      // and the ESS "My Leave" list show, per request, exactly which
      // manager approved/rejected/is still pending, with zero extra round
      // trips. See leave_request_approvals' own header comment.
      MANAGER_APPROVAL_INCLUDE,
    ],
  });
  return { rows: await withEmployeePhoto(rows), count };
}

// companyId null looks the request up in ANY company — only for a
// cross-company manager, whose access is then proven against the request's
// own snapshotted managerApprovals (middleware/approvalAccess.js).
async function getLeaveRequestForDecision({ companyId, id }) {
  const request = await db.LeaveRequest.findOne({
    where: { id },
    include: [
      {
        model: db.Employee,
        as: 'employee',
        where: companyId ? { companyId } : undefined,
        required: true,
        attributes: ['id', 'companyId', 'brandId', 'managerId', 'userId', 'rosterGroupId'],
      },
      { model: db.LeaveType, as: 'leaveType' },
      MANAGER_APPROVAL_INCLUDE,
    ],
  });
  if (!request) throw new HttpError(404, 'Leave request not found');
  return request;
}

// PHASE4_MODELS.md's workflow notes, in order: compute working days, check
// balance (unless the leave type allows negative balance), check
// applicable_after_days eligibility, then create as 'pending'.
//
// Comp-off (leave_type.code === 'CO') is resolved by consuming a specific
// comp_off_credits row rather than leave_balances (see leave_requests
// migration comment) — since a single row can only link to one credit,
// comp-off requests are constrained to a single day here; taking multiple
// comp-off days means submitting multiple 1-day requests.
// `notify` defaults true for the normal employee-submits-a-request flow;
// attendance.service.js::bulkSetAttendanceStatus passes false for both this
// and approveLeaveRequest below (it creates-and-immediately-approves in one
// admin action, so a "pending request" notification to the manager would be
// stale/confusing by the time anyone saw it — the admin path sends its own
// single "who changed it" notification instead).
// The leave type whose leave_balances row a request is charged against — the
// snapshot taken at submission, else the request's own type (every request
// created before linked types existed).
function balanceTypeIdOf(request) {
  return request.balanceLeaveTypeId || request.leaveTypeId;
}

// Days of a leave charged to each leave_balances row. A range crossing a
// balance period boundary (a monthly_reset month, the yearly cycle date, the
// end of probation) is split by working days so each period pays for its own
// dates. Any difference from `days` (holidays edited since the request was
// made) lands on the first row, so the total charged always equals `days`.
async function balanceCharges({ employee, leaveTypeId, fromDate, toDate, days, transaction }) {
  const first = await getOrCreateBalance({ employeeId: employee.id, leaveTypeId, dateStr: fromDate, transaction });
  if (fromDate === toDate) return [{ balance: first, days: Number(days) }];

  const byRow = new Map([[first.id, { balance: first, days: 0 }]]);
  let counted = 0;
  for (const dateStr of datesBetween(fromDate, toDate)) {
    // eslint-disable-next-line no-await-in-loop
    const working = await isWorkingDay({
      employeeId: employee.id,
      companyId: employee.companyId,
      brandId: employee.brandId,
      rosterGroupId: employee.rosterGroupId,
      dateStr,
    });
    if (!working) continue;
    // eslint-disable-next-line no-await-in-loop
    const balance = await getOrCreateBalance({ employeeId: employee.id, leaveTypeId, dateStr, transaction });
    const entry = byRow.get(balance.id) || { balance, days: 0 };
    entry.days += 1;
    byRow.set(balance.id, entry);
    counted += 1;
  }
  byRow.get(first.id).days += Number(days) - counted;
  return [...byRow.values()].filter((entry) => entry.days !== 0);
}

// sign +1 charges the leave, -1 refunds it.
async function applyBalanceCharges({ request, sign, transaction }) {
  const charges = await balanceCharges({
    employee: request.employee,
    leaveTypeId: balanceTypeIdOf(request),
    fromDate: request.fromDate,
    toDate: request.toDate,
    days: request.days,
    transaction,
  });
  for (const { balance, days } of charges) {
    const used = Number(balance.used) + sign * days;
    // eslint-disable-next-line no-await-in-loop
    await balance.update({ used, balance: Number(balance.allotted) - used }, { transaction });
  }
}

const HALF_DAY_SESSIONS = ['first_half', 'second_half'];

async function createLeaveRequest({
  companyId,
  employeeId,
  leaveTypeId,
  fromDate,
  toDate,
  reason,
  halfDaySession,
  notify = true,
}) {
  const employee = await db.Employee.findOne({ where: { id: employeeId, companyId } });
  if (!employee) throw new HttpError(404, 'Employee not found');

  const leaveType = await db.LeaveType.findOne({ where: { id: leaveTypeId, companyId } });
  if (!leaveType) throw new HttpError(400, 'Leave type not found for this company');

  if (new Date(toDate) < new Date(fromDate)) {
    throw new HttpError(400, 'toDate cannot be before fromDate');
  }

  // Admin-configured gender restriction (leave_types.applicable_gender) —
  // the frontend's own leave-type dropdown already excludes a mismatched
  // type (see leaveType.service.js::listLeaveTypes's employeeId-scoped
  // filter), this is the server-side backstop against a spoofed leaveTypeId.
  // An employee with no gender set on file (employees.gender null) can never
  // satisfy a real restriction, same "don't guess eligibility" stance as the
  // list-filtering side.
  if (leaveType.applicableGender !== 'all' && employee.gender !== leaveType.applicableGender) {
    throw new HttpError(422, `${leaveType.name} is not applicable for your gender`);
  }

  const isCompOff = leaveType.code === 'CO';
  if (isCompOff && fromDate !== toDate) {
    throw new HttpError(400, 'Comp-off requests must be a single day — submit one request per day');
  }

  // Same single-day constraint as comp-off, for the same reason: an approved
  // Week Off Leave day needs to cleanly reverse into a comp-off credit if the
  // employee ends up actually working that specific date (see
  // compOff.service.js::checkAndCreateCompOffCredit) — a multi-day range
  // would have no clean way to partially reverse just one day's worth of
  // balance/status. Taking multiple basis days means multiple 1-day requests.
  const isWeekOffLeaveType = !!leaveType.isWeekOffBucket;

  // Linked type (e.g. Half Day → Annual Leave at 0.5): one date per use,
  // charged against the source type's balance. A 0.5 deduction is a half-day
  // leave and must say which half.
  const isLinked = !!leaveType.deductFromLeaveTypeId;
  const deductionPerUse = isLinked ? Number(leaveType.deductionPerUse) || 1 : null;
  const isHalfDay = isLinked && deductionPerUse === 0.5;
  if (isLinked && fromDate !== toDate) {
    throw new HttpError(400, `${leaveType.name} is for a single date — submit one request per day`);
  }
  if (isHalfDay && !HALF_DAY_SESSIONS.includes(halfDaySession)) {
    throw new HttpError(400, 'Choose First Half or Second Half for a half-day leave');
  }
  const session = isHalfDay ? halfDaySession : null;
  let balanceLeaveType = leaveType;
  if (isLinked) {
    balanceLeaveType = await db.LeaveType.findOne({ where: { id: leaveType.deductFromLeaveTypeId, companyId } });
    if (!balanceLeaveType) throw new HttpError(422, `${leaveType.name} is not linked to a valid leave type`);
  }
  if (isWeekOffLeaveType && fromDate !== toDate) {
    throw new HttpError(400, 'Week Off Leave requests must be a single day — submit one request per day');
  }

  // Admin-assigned, per-employee restriction (employees.week_off_leave_blocked_days)
  // — day(s)-of-week this employee may not apply Week Off Leave against, even
  // though the Shift's own basis days make them generally eligible. The
  // frontend already keeps these dates un-pickable in the calendar for this
  // leave type; this is the server-side backstop against a spoofed request.
  if (
    isWeekOffLeaveType &&
    Array.isArray(employee.weekOffLeaveBlockedDays) &&
    employee.weekOffLeaveBlockedDays.length > 0
  ) {
    const blockedSet = new Set(employee.weekOffLeaveBlockedDays);
    const blockedDate = datesBetween(fromDate, toDate).find((dateStr) =>
      blockedSet.has(new Date(`${dateStr}T00:00:00`).getDay())
    );
    if (blockedDate) {
      throw new HttpError(400, `You cannot apply Week Off Leave on ${blockedDate} — that day is blocked for you`);
    }
  }

  const policy = await resolveLeavePolicy({ companyId, leaveTypeId, rosterGroupId: employee.rosterGroupId });
  if (policy && policy.applicableAfterDays > 0 && employee.dateOfJoining) {
    const eligibleFrom = addDays(employee.dateOfJoining, policy.applicableAfterDays);
    if (fromDate < eligibleFrom) {
      throw new HttpError(422, `Not eligible for this leave type until ${eligibleFrom}`);
    }
  }

  const candidateDates = datesBetween(fromDate, toDate);
  const workingFlags = await Promise.all(
    candidateDates.map((dateStr) =>
      isWorkingDay({ employeeId, companyId, brandId: employee.brandId, rosterGroupId: employee.rosterGroupId, dateStr })
    )
  );
  const workingDayCount = workingFlags.filter(Boolean).length;
  if (workingDayCount === 0) {
    throw new HttpError(422, 'No working days in the selected range');
  }
  // A linked type is always a single (working) date, charged its own
  // per-use deduction rather than a whole day.
  const days = isLinked ? deductionPerUse : workingDayCount;

  // Two half-day requests may share a date only if they're for different
  // halves; anything else overlapping (a full day on either side, or the
  // same half twice) is a conflict.
  const overlappingRows = await db.LeaveRequest.findAll({
    where: {
      employeeId,
      status: { [Op.in]: ['pending', 'approved'] },
      fromDate: { [Op.lte]: toDate },
      toDate: { [Op.gte]: fromDate },
    },
    attributes: ['id', 'halfDaySession'],
  });
  const conflicts = overlappingRows.filter(
    (row) => !session || !row.halfDaySession || row.halfDaySession === session
  );
  if (conflicts.length > 0) {
    throw new HttpError(409, 'An overlapping leave request already exists');
  }

  let compOffCreditId = null;
  if (isCompOff) {
    const credit = await db.CompOffCredit.findOne({
      // expiryDate: null means "earned under a carry-forward policy, never
      // expires" (see compOff.service.js) — still a valid credit to spend,
      // so it can't be excluded by a plain >= fromDate comparison.
      where: {
        employeeId,
        status: 'approved',
        [Op.or]: [{ expiryDate: null }, { expiryDate: { [Op.gte]: fromDate } }],
      },
      order: [['earnedDate', 'ASC']],
    });
    if (!credit) throw new HttpError(422, 'No available comp-off credit for this employee');
    compOffCreditId = credit.id;
  } else {
    // The policy that governs the balance being charged — the source type's
    // for a linked type. A linked type is unusable if the employee's Roster
    // doesn't have the source leave at all (there's no balance to charge).
    const balancePolicy = isLinked
      ? await resolveLeavePolicy({ companyId, leaveTypeId: balanceLeaveType.id, rosterGroupId: employee.rosterGroupId })
      : policy;
    if (isLinked && !balancePolicy) {
      throw new HttpError(422, `${leaveType.name} uses your ${balanceLeaveType.name} balance, which isn't available on your Roster`);
    }

    // No sufficiency check (balance may go negative) for an Unlimited quota
    // or an unpaid (LWP-style) type — usage is still recorded on approval.
    const skipCheck = (balancePolicy && balancePolicy.isUnlimited) || !leaveType.isPaid || !balanceLeaveType.isPaid;
    if (!skipCheck) {
      const charges = await balanceCharges({ employee, leaveTypeId: balanceLeaveType.id, fromDate, toDate, days });

      // A balance row only drops on approval, so requests still pending aren't
      // reflected in it yet — without counting them, an employee could submit
      // any number of requests that each fit the balance on their own.
      const pendingRequests = await db.LeaveRequest.findAll({
        where: {
          employeeId,
          status: 'pending',
          [Op.or]: [
            { balanceLeaveTypeId: balanceLeaveType.id },
            { balanceLeaveTypeId: null, leaveTypeId: balanceLeaveType.id },
          ],
        },
      });
      const pendingByRow = new Map();
      for (const pending of pendingRequests) {
        // eslint-disable-next-line no-await-in-loop
        const pendingCharges = await balanceCharges({
          employee,
          leaveTypeId: balanceLeaveType.id,
          fromDate: pending.fromDate,
          toDate: pending.toDate,
          days: pending.days,
        });
        for (const { balance, days: chargedDays } of pendingCharges) {
          pendingByRow.set(balance.id, (pendingByRow.get(balance.id) || 0) + chargedDays);
        }
      }

      if (
        charges.some(
          (charge) => Number(charge.balance.balance) - (pendingByRow.get(charge.balance.id) || 0) < charge.days
        )
      ) {
        throw new HttpError(
          422,
          isLinked ? `Insufficient ${balanceLeaveType.name} balance` : 'Insufficient leave balance'
        );
      }
    }
  }

  let request;
  try {
    request = await db.LeaveRequest.create({
      employeeId,
      leaveTypeId,
      fromDate,
      toDate,
      days,
      reason: reason || null,
      status: 'pending',
      compOffCreditId,
      halfDaySession: session,
      balanceLeaveTypeId: isLinked ? balanceLeaveType.id : null,
    });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      throw new HttpError(409, 'That comp-off credit was just claimed by another request');
    }
    throw err;
  }

  // Snapshot the employee's CURRENT full manager set (primary + additional,
  // see managerScope.js::getManagersForEmployee) into one pending
  // leave_request_approvals row per manager — this is what the multi-manager
  // AND-gate approval workflow below actually decides against, and it stays
  // fixed even if the employee's managers change later (see the migration's
  // header comment for why that matters). Zero managers is a valid state
  // (nothing to snapshot) — the request then relies entirely on a
  // company/brand-wide admin to decide it, same as before this feature.
  const managers = await getManagersForEmployee({ companyId, employeeId });
  if (managers.length > 0) {
    await db.LeaveRequestApproval.bulkCreate(
      managers.map((manager) => ({
        companyId,
        leaveRequestId: request.id,
        managerEmployeeId: manager.id,
        status: 'pending',
      }))
    );
  }

  if (notify) {
    const employeeLabel = employee.name || employee.employeeCode;
    const managerCountNote = managers.length > 1 ? ` (needs all ${managers.length} of your managers)` : '';
    // In each manager's OWN company — a cross-company manager reads
    // notifications under their own tenant.
    await notifyManagers(managers, {
      type: 'approval_pending',
      requestType: 'leave_request',
      requestId: request.id,
      title: `New leave request from ${employeeLabel}`,
      body: `${fromDate} → ${toDate}${managerCountNote}`,
    });
    await notifyApprovers({
      companyId,
      brandId: employee.brandId,
      code: 'leave_request:approve',
      adminOnly: managers.length === 0, // no manager → only admins can decide
      excludeUserId: employee.userId,
      type: 'approval_pending',
      requestType: 'leave_request',
      requestId: request.id,
      title: `New leave request from ${employeeLabel}`,
      body: `${fromDate} → ${toDate}`,
    });
  }

  return request;
}

// Marks every still-'pending' per-manager row 'bypassed' (never silently
// left 'pending' — that would misleadingly suggest a decision is still
// outstanding once the whole request is already finalized — and never
// falsely flipped to 'approved'/'rejected', since that manager genuinely
// never decided). Shared by both admin-bypass paths below. Notifies each
// bypassed manager so a pending item in their queue doesn't sit there
// looking actionable after someone else already decided it for them.
async function bypassPendingManagerApprovals({ companyId, request, transaction }) {
  const stillPending = request.managerApprovals.filter((a) => a.status === 'pending');
  if (stillPending.length === 0) return [];

  await db.LeaveRequestApproval.update(
    { status: 'bypassed', decidedAt: new Date() },
    { where: { id: { [Op.in]: stillPending.map((a) => a.id) } }, transaction }
  );
  return stillPending;
}

// On approval: decrement leave_balances (or flip the linked comp-off credit
// to 'used'), then write attendance rows with status='leave' for the
// *working* days in the range only — a holiday/weekoff inside the range was
// never counted in `days` (see createLeaveRequest), so it must not be
// overwritten with a 'leave' status either. Mirrors
// od_request.service.js::approveOdRequest's findOrCreate-per-date pattern.
// Shared by both the admin-bypass path (approveLeaveRequest below) and the
// manager-consensus path (decideLeaveRequestAsManager, once its last
// pending manager approves) — decisionMode/actorEmployeeId/actorUserId
// differ, the actual balance/attendance side effects don't.
async function applyLeaveApprovalSideEffects({ companyId, request, actorEmployeeId, actorUserId, decisionMode, transaction: t }) {
  await request.update(
    { status: 'approved', approverId: actorEmployeeId || null, approverUserId: actorUserId, decisionMode },
    { transaction: t }
  );
  await recordApprovalDecision({
    companyId,
    requestType: 'leave_request',
    requestId: request.id,
    action: 'approved',
    actorUserId,
    actorEmployeeId: actorEmployeeId || null,
    transaction: t,
  });

  if (request.compOffCreditId) {
    const credit = await db.CompOffCredit.findOne({ where: { id: request.compOffCreditId }, transaction: t });
    if (!credit || credit.status !== 'approved') {
      throw new HttpError(409, 'Linked comp-off credit is no longer approved/available');
    }
    await credit.update({ status: 'used' }, { transaction: t });
  } else {
    // Usage is tracked in leave_balances even for unpaid (LWP-style)
    // types — only the insufficient-balance rejection at request-creation
    // time is skipped for those; approval still records the consumption,
    // which is allowed to push balance negative.
    await applyBalanceCharges({ request, sign: 1, transaction: t });
  }

  // Optional sandwich rule (salary template) — holidays/week-offs between
  // this leave and another approved one count as leave too.
  const sandwichDates = await applySandwichOnApproval({ request, transaction: t });
  recalcPayrollFor(request, sandwichDates, t);

  // A half-day leave doesn't write a 'leave' row — the employee works the
  // other half. A day already punched as 'present' becomes 'half_day' (a
  // later check-in gets it from applyAttendancePunch). Payroll pays the
  // leave half from the request itself (modules/payroll/payrollEngine.js).
  if (request.halfDaySession) {
    const attendance = await db.Attendance.findOne({
      where: { employeeId: request.employeeId, date: request.fromDate },
      transaction: t,
    });
    if (attendance && attendance.status === 'present') {
      await attendance.update({ status: 'half_day' }, { transaction: t });
    }
    return;
  }

  for (const date of datesBetween(request.fromDate, request.toDate)) {
    const working = await isWorkingDay({
      employeeId: request.employeeId,
      companyId,
      brandId: request.employee.brandId,
      rosterGroupId: request.employee.rosterGroupId,
      dateStr: date,
    });
    if (!working) continue;

    const [attendance] = await db.Attendance.findOrCreate({
      where: { employeeId: request.employeeId, date },
      defaults: { employeeId: request.employeeId, date, status: 'leave' },
      transaction: t,
    });
    if (attendance.status !== 'leave') {
      await attendance.update({ status: 'leave' }, { transaction: t });
    }
  }
}

// ADMIN-BYPASS path only — reached when the caller holds the plain
// company/brand-wide leave_request:approve grant (see
// leaveRequest.routes.js's requireDecisionAccess). Finalizes immediately
// regardless of how many of the employee's managers have (or haven't)
// decided yet — that's the explicit "admin approval bypasses everyone"
// requirement. A manager's own individual decision goes through
// decideLeaveRequestAsManager below instead, which respects the AND-gate.
async function approveLeaveRequest({ companyId, id, approverId, approverUserId, notify = true }) {
  const request = await getLeaveRequestForDecision({ companyId, id });
  if (request.status !== 'pending') throw new HttpError(409, 'Leave request already decided');

  let bypassedManagers = [];
  await db.sequelize.transaction(async (t) => {
    await applyLeaveApprovalSideEffects({
      companyId,
      request,
      actorEmployeeId: approverId,
      actorUserId: approverUserId,
      decisionMode: 'admin_override',
      transaction: t,
    });
    bypassedManagers = await bypassPendingManagerApprovals({ companyId, request, transaction: t });
  });

  if (notify) {
    await notifyUser({
      companyId,
      userId: request.employee.userId,
      type: 'approval_decision',
      requestType: 'leave_request',
      requestId: request.id,
      title: 'Your leave request was approved',
      body: `${request.fromDate} → ${request.toDate} — approved directly by an admin.`,
    });
    await Promise.all(
      bypassedManagers.map((approval) =>
        notifyUser({
          companyId: approval.manager?.companyId || companyId,
          userId: approval.manager?.userId,
          type: 'approval_decision',
          requestType: 'leave_request',
          requestId: request.id,
          title: 'A leave request you were reviewing was already decided',
          body: 'An admin approved it directly — no action needed from you.',
        })
      )
    );
  }

  return request;
}

// ADMIN-BYPASS path only — see approveLeaveRequest's header comment; the
// same bypass applies symmetrically to a reject.
async function rejectLeaveRequest({ companyId, id, approverId, approverUserId, reason }) {
  if (!reason || !reason.trim()) throw new HttpError(400, 'A reason is required to reject a leave request');

  const request = await getLeaveRequestForDecision({ companyId, id });
  if (request.status !== 'pending') throw new HttpError(409, 'Leave request already decided');

  let bypassedManagers = [];
  await db.sequelize.transaction(async (t) => {
    await request.update(
      {
        status: 'rejected',
        approverId: approverId || null,
        approverUserId,
        rejectionReason: reason.trim(),
        decisionMode: 'admin_override',
      },
      { transaction: t }
    );
    await recordApprovalDecision({
      companyId,
      requestType: 'leave_request',
      requestId: request.id,
      action: 'rejected',
      actorUserId: approverUserId,
      actorEmployeeId: approverId || null,
      reason: reason.trim(),
      transaction: t,
    });
    bypassedManagers = await bypassPendingManagerApprovals({ companyId, request, transaction: t });
  });

  await notifyUser({
    companyId,
    userId: request.employee.userId,
    type: 'approval_decision',
    requestType: 'leave_request',
    requestId: request.id,
    title: 'Your leave request was rejected',
    body: reason.trim(),
  });
  await Promise.all(
    bypassedManagers.map((approval) =>
      notifyUser({
        companyId: approval.manager?.companyId || companyId,
        userId: approval.manager?.userId,
        type: 'approval_decision',
        requestType: 'leave_request',
        requestId: request.id,
        title: 'A leave request you were reviewing was already decided',
        body: 'An admin rejected it directly — no action needed from you.',
      })
    )
  );

  return request;
}

// MANAGER-CONSENSUS path — reached only via the `_reports` permission
// variant (see requireDecisionAccess), i.e. the caller is genuinely one of
// this SPECIFIC request's snapshotted managers (leave_request_approvals),
// never a live/current re-check. A single manager's decision never finalizes
// the request by itself:
//   - 'rejected' finalizes the WHOLE request as rejected immediately (any
//     one manager saying no is enough — matches the "sabne approve kiya to
//     hi approve hoga" requirement's other half).
//   - 'approved' only finalizes once every OTHER manager has also approved;
//     until then the request stays 'pending' and the employee gets a
//     progress notification (N/total approved so far).
async function decideLeaveRequestAsManager({ companyId, id, managerEmployeeId, approverUserId, decision, reason }) {
  if (decision === 'rejected' && (!reason || !reason.trim())) {
    throw new HttpError(400, 'A reason is required to reject a leave request');
  }

  const request = await getLeaveRequestForDecision({ companyId, id });
  if (request.status !== 'pending') throw new HttpError(409, 'Leave request already decided');

  const myApproval = request.managerApprovals.find(
    (approval) => String(approval.managerEmployeeId) === String(managerEmployeeId)
  );
  if (!myApproval) {
    throw new HttpError(403, 'You are not one of the managers assigned to this request');
  }
  if (myApproval.status !== 'pending') {
    throw new HttpError(409, 'You already decided this request');
  }

  // From the snapshot row's include, not a fresh Employee lookup — this runs
  // under the REQUEST's company tenant, which would hide a manager from a
  // sibling company of the Group.
  const managerLabel = myApproval.manager?.name || myApproval.manager?.employeeCode || 'A manager';

  let outcome; // 'rejected' | 'approved' | 'pending' (approved but not yet final)
  let approvedCount = 0;
  let totalManagers = request.managerApprovals.length;

  await db.sequelize.transaction(async (t) => {
    await myApproval.update(
      { status: decision, reason: decision === 'rejected' ? reason.trim() : null, decidedAt: new Date() },
      { transaction: t }
    );
    // One history row per vote — except the vote that finalizes the
    // request, where applyLeaveApprovalSideEffects records the 'approved'
    // row itself (same as odRequest.service.js), or it would show twice.
    const recordVote = () =>
      recordApprovalDecision({
        companyId,
        requestType: 'leave_request',
        requestId: request.id,
        action: decision,
        actorUserId: approverUserId,
        actorEmployeeId: managerEmployeeId,
        reason: decision === 'rejected' ? reason.trim() : undefined,
        transaction: t,
      });

    if (decision === 'rejected') {
      await recordVote();
      await request.update(
        {
          status: 'rejected',
          approverId: managerEmployeeId,
          approverUserId,
          rejectionReason: reason.trim(),
          decisionMode: 'manager_consensus',
        },
        { transaction: t }
      );
      outcome = 'rejected';
      return;
    }

    // Re-check inside the same transaction so the finalize decision is made
    // against the freshest possible view of every manager's row.
    const freshApprovals = await db.LeaveRequestApproval.findAll({
      where: { leaveRequestId: request.id },
      transaction: t,
    });
    totalManagers = freshApprovals.length;
    const stillPending = freshApprovals.filter((approval) => approval.status !== 'approved');
    approvedCount = freshApprovals.length - stillPending.length;

    if (stillPending.length === 0) {
      await applyLeaveApprovalSideEffects({
        companyId,
        request,
        actorEmployeeId: managerEmployeeId,
        actorUserId: approverUserId,
        decisionMode: 'manager_consensus',
        transaction: t,
      });
      outcome = 'approved';
    } else {
      await recordVote();
      outcome = 'pending';
    }
  });

  if (outcome === 'rejected') {
    await notifyUser({
      companyId,
      userId: request.employee.userId,
      type: 'approval_decision',
      requestType: 'leave_request',
      requestId: request.id,
      title: 'Your leave request was rejected',
      body: `${managerLabel}: ${reason.trim()}`,
    });
  } else if (outcome === 'approved') {
    await notifyUser({
      companyId,
      userId: request.employee.userId,
      type: 'approval_decision',
      requestType: 'leave_request',
      requestId: request.id,
      title: 'Your leave request was approved',
      body:
        totalManagers > 1
          ? `${request.fromDate} → ${request.toDate} — all ${totalManagers} of your managers approved it.`
          : `${request.fromDate} → ${request.toDate}`,
    });
  } else {
    await notifyUser({
      companyId,
      userId: request.employee.userId,
      type: 'approval_progress',
      requestType: 'leave_request',
      requestId: request.id,
      title: `${managerLabel} approved your leave request`,
      body: `${approvedCount}/${totalManagers} managers have approved — waiting on the rest.`,
    });
  }

  return request;
}

// ADMIN-only (requireDecisionAccess('approve', { adminOnly: true })): reverts
// an already-approved request, whoever approved it (admin or managers), and
// undoes exactly what applyLeaveApprovalSideEffects did — the days go back
// into leave_balances (or the comp-off credit becomes spendable again), and
// the 'leave' attendance rows it wrote go back to what a day with no leave
// looks like ('present' if they did punch in, else 'absent' — same as the
// attendance board derives for a working day with no row). The rows are
// updated, not deleted: attendance has a non-partial unique
// (employee_id, date) index, so a soft-deleted row would block the
// employee's next check-in on that date. A reason is mandatory.
//
// A month whose payroll is already generated is recalculated afterwards
// (modules/payroll/payrollEngine.js) — the difference carries into the next payroll.
async function revokeLeaveRequest({ companyId, id, actorEmployeeId, actorUserId, reason }) {
  if (!reason || !reason.trim()) throw new HttpError(400, 'A reason is required to revert a leave request');

  const request = await getLeaveRequestForDecision({ companyId, id });
  if (request.status !== 'approved') throw new HttpError(409, 'Only an approved leave request can be reverted');

  await db.sequelize.transaction(async (t) => {
    if (request.compOffCreditId) {
      const credit = await db.CompOffCredit.findOne({ where: { id: request.compOffCreditId }, transaction: t });
      if (credit && credit.status === 'used') {
        const today = dateOnly(new Date());
        const stillValid = !credit.expiryDate || credit.expiryDate >= today;
        await credit.update({ status: stillValid ? 'approved' : 'expired' }, { transaction: t });
      }
    } else {
      await applyBalanceCharges({ request, sign: -1, transaction: t });
    }

    const sandwichDates = await reverseSandwichForLeave({ request, transaction: t });
    recalcPayrollFor(request, sandwichDates, t);

    // A half-day leave only ever turned 'present' into 'half_day' (see
    // applyLeaveApprovalSideEffects) — put that back unless the other half
    // is still an approved half-day leave.
    if (request.halfDaySession) {
      const row = await db.Attendance.findOne({
        where: { employeeId: request.employeeId, date: request.fromDate, status: 'half_day' },
        transaction: t,
      });
      const otherHalf =
        row &&
        (await hasApprovedHalfDayLeave({
          employeeId: request.employeeId,
          date: request.fromDate,
          excludeRequestId: request.id,
          transaction: t,
        }));
      if (row && !otherHalf) {
        await row.update({ status: row.checkIn ? 'present' : 'absent' }, { transaction: t });
      }
    } else {
      const rows = await db.Attendance.findAll({
        where: {
          employeeId: request.employeeId,
          date: { [Op.between]: [request.fromDate, request.toDate] },
          status: 'leave',
        },
        transaction: t,
      });
      for (const row of rows) {
        await row.update({ status: row.checkIn ? 'present' : 'absent' }, { transaction: t });
      }
    }

    await request.update(
      {
        status: 'revoked',
        revokedAt: new Date(),
        revokedByUserId: actorUserId,
        revokeReason: reason.trim(),
        // The link is uniquely indexed — keeping it would stop the credit
        // ever being spent on another request.
        compOffCreditId: null,
      },
      { transaction: t }
    );
    await recordApprovalDecision({
      companyId,
      requestType: 'leave_request',
      requestId: request.id,
      action: 'revoked',
      actorUserId,
      actorEmployeeId: actorEmployeeId || null,
      reason: reason.trim(),
      transaction: t,
    });
  });

  await notifyUser({
    companyId,
    userId: request.employee.userId,
    type: 'approval_decision',
    requestType: 'leave_request',
    requestId: request.id,
    title: 'Your approved leave was reverted',
    body: `${request.fromDate} → ${request.toDate}: ${reason.trim()}`,
  });

  return request;
}

async function cancelLeaveRequest({ companyId, employeeId, id }) {
  const request = await db.LeaveRequest.findOne({ where: { id, employeeId } });
  if (!request) throw new HttpError(404, 'Leave request not found');
  if (request.status !== 'pending') throw new HttpError(409, 'Only a pending leave request can be cancelled');

  await request.update({ status: 'cancelled' });

  const employee = await db.Employee.findByPk(employeeId, {
    attributes: ['id', 'name', 'employeeCode', 'brandId', 'managerId', 'userId'],
  });
  const employeeLabel = employee?.name || employee?.employeeCode || 'An employee';
  const managers = await getManagersForEmployee({ companyId, employeeId });
  await notifyManagers(managers, {
    type: 'request_cancelled',
    requestType: 'leave_request',
    requestId: request.id,
    title: `${employeeLabel} cancelled their leave request`,
    body: `${request.fromDate} → ${request.toDate}`,
  });
  await notifyApprovers({
    companyId,
    brandId: employee?.brandId,
    code: 'leave_request:approve',
    adminOnly: managers.length === 0, // no manager → only admins can decide
    excludeUserId: employee?.userId,
    type: 'request_cancelled',
    requestType: 'leave_request',
    requestId: request.id,
    title: `${employeeLabel} cancelled their leave request`,
    body: `${request.fromDate} → ${request.toDate}`,
  });

  return request;
}

// Every approved leave (full-day or half-day) covering one employee's date —
// used by attendance corrections, which must never silently override an
// approved leave (attendanceRegularization.service.js) and must revert it
// when an admin deliberately changes the day's status
// (attendance.service.js::bulkSetAttendanceStatus).
async function findApprovedLeavesOnDate({ employeeId, date }) {
  return db.LeaveRequest.findAll({
    where: { employeeId, status: 'approved', fromDate: { [Op.lte]: date }, toDate: { [Op.gte]: date } },
    include: [{ model: db.LeaveType, as: 'leaveType', attributes: ['id', 'name'] }],
  });
}

module.exports = {
  findApprovedLeavesOnDate,
  listLeaveRequests,
  getLeaveRequestForDecision,
  createLeaveRequest,
  approveLeaveRequest,
  rejectLeaveRequest,
  decideLeaveRequestAsManager,
  revokeLeaveRequest,
  cancelLeaveRequest,
};
