'use strict';

const { Op } = require('sequelize');
const db = require('../../models');
const { HttpError } = require('../../utils/errors');
const { employeeSearchWhere } = require('../../utils/employeeSearch');
const { isHoliday, isWeeklyOff } = require('../../utils/workingDays');
const { addDays } = require('../../utils/dateRange');
const { recordApprovalDecision } = require('../../utils/approvalHistory');
const { notifyUser, notifyApprovers } = require('../../utils/notifications');
const { withEmployeePhoto } = require('../../utils/employeePhoto');
const { getOrCreateBalance } = require('./leaveBalance.service');
const {
  snapshotManagerApprovals,
  bypassPendingManagerApprovals,
  castManagerVote,
  notifyManagers,
  MANAGER_INCLUDE,
} = require('../../utils/managerApprovals');

const MANAGER_APPROVAL_INCLUDE = { model: db.CompOffCreditApproval, as: 'managerApprovals', include: [MANAGER_INCLUDE] };

// An approved Week Off Leave (isWeekOffBucket) request for this exact date —
// the 0-weekly-off-shift equivalent of a real weekly-off day (see
// checkAndCreateCompOffCredit below). Single-day only by construction
// (leaveRequest.service.js::createLeaveRequest rejects a multi-day Week Off
// Leave request), so this is always a plain single-row lookup, never a
// range match.
async function findApprovedWeekOffLeaveRequest({ employeeId, dateStr, transaction }) {
  return db.LeaveRequest.findOne({
    where: { employeeId, status: 'approved', fromDate: dateStr, toDate: dateStr },
    include: [{ model: db.LeaveType, as: 'leaveType', where: { isWeekOffBucket: true } }],
    transaction,
  });
}

// Un-does an approved Week Off Leave request the moment the employee turns
// out to actually be present that day — the leave was never taken, so
// charging it against their balance would be a pure loss; a comp-off credit
// (created by the caller, checkAndCreateCompOffCredit) is the correct
// substitute, letting them bank the day off for later instead. Deliberately
// its own transaction, separate from the credit-creation call site's own
// (best-effort, non-transactional) context — same trade-off already accepted
// for comp-off credit creation itself (a side effect of attendance, not part
// of its atomic contract).
async function reverseWeekOffLeaveForAttendance({ request, employee }) {
  await db.sequelize.transaction(async (t) => {
    await request.update({ status: 'cancelled' }, { transaction: t });
    const balance = await getOrCreateBalance({
      employeeId: request.employeeId,
      leaveTypeId: request.leaveTypeId,
      dateStr: request.fromDate,
      transaction: t,
    });
    const used = Number(balance.used) - Number(request.days);
    await balance.update({ used, balance: Number(balance.allotted) - used }, { transaction: t });
  });

  await notifyUser({
    companyId: employee.companyId,
    userId: employee.userId,
    type: 'approval_decision',
    requestType: 'leave_request',
    requestId: request.id,
    title: 'Your Week Off Leave was auto-reversed',
    body: `You were marked present on ${request.fromDate}, so this leave was cancelled and refunded — you've been credited a comp-off day instead.`,
  });
}

// Triggered from the attendance write path (Phase-3), not a user action.
// Called from every place an attendance row can be written with status
// 'present' or 'on_duty': attendance.service.js::checkIn,
// odRequest.service.js::approveOdRequest,
// attendanceRegularization.service.js::approveRegularization, and
// attendance.service.js::bulkSetAttendanceStatus. An employee with no
// compOffPolicyId (the default — comp-off is opt-in, per the Comp Off
// Setting page) earns nothing here, full stop, regardless of whether the
// day is actually a holiday/week-off/approved-Week-Off-Leave day.
async function checkAndCreateCompOffCredit({ employeeId, attendanceId, dateStr, transaction }) {
  const employee = await db.Employee.findOne({ where: { id: employeeId }, transaction });
  if (!employee || !employee.compOffPolicyId) return null;

  const policy = await db.CompOffPolicy.findOne({
    where: { id: employee.compOffPolicyId, companyId: employee.companyId },
    transaction,
  });
  if (!policy) return null;

  const holiday = await isHoliday({
    companyId: employee.companyId,
    brandId: employee.brandId,
    rosterGroupId: employee.rosterGroupId,
    dateStr,
  });
  const weeklyOff = holiday ? false : await isWeeklyOff({ employeeId, dateStr });
  // Only looked up when neither of the above already qualifies — a 0-weekly-
  // off shift's employee has no `weeklyOff` day at all, so this is their
  // only path in; an employee with a real weekly-off day never needs it.
  const weekOffLeaveRequest =
    !holiday && !weeklyOff ? await findApprovedWeekOffLeaveRequest({ employeeId, dateStr, transaction }) : null;
  if (!holiday && !weeklyOff && !weekOffLeaveRequest) return null;

  const existing = await db.CompOffCredit.findOne({ where: { sourceAttendanceId: attendanceId }, transaction });
  if (existing) return existing;

  const credit = await db.CompOffCredit.create(
    {
      employeeId,
      sourceAttendanceId: attendanceId,
      earnedDate: dateStr,
      status: 'pending_approval',
      // Null (never expires) for a carry-forward policy — see the migration
      // that made this column nullable and CompOffPolicy's own comment.
      expiryDate: policy.carryForward ? null : addDays(dateStr, policy.expiryDays),
    },
    { transaction }
  );

  // Every one of the employee's managers (primary + additional, any company
  // of the Group) must approve it — same AND-gate as leave/OD.
  const managers = await snapshotManagerApprovals({
    ApprovalModel: db.CompOffCreditApproval,
    fkField: 'compOffCreditId',
    requestId: credit.id,
    companyId: employee.companyId,
    employeeId,
    transaction,
  });

  if (weekOffLeaveRequest) {
    await reverseWeekOffLeaveForAttendance({ request: weekOffLeaveRequest, employee });
  }

  // Every call site (attendance.service.js::detectCompOffSafely,
  // odRequest.service.js/attendanceRegularization.service.js's approve
  // functions) already calls this outside its own transaction and wraps it
  // in try/catch, so a notification failure here can't roll back the credit.
  await notifyManagers(managers, {
    type: 'approval_pending',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: `New comp-off credit pending approval for ${employee.name || employee.employeeCode}`,
    body: `Earned ${dateStr}${managers.length > 1 ? ` (needs all ${managers.length} managers)` : ''}`,
  });
  await notifyApprovers({
    companyId: employee.companyId,
    brandId: employee.brandId,
    code: 'comp_off:approve',
    adminOnly: managers.length === 0, // no manager → only admins can decide
    excludeUserId: employee.userId,
    type: 'approval_pending',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: `New comp-off credit pending approval for ${employee.name || employee.employeeCode}`,
    body: `Earned ${dateStr}`,
  });

  return credit;
}

// Manual grant, via the "Assign Comp-Off" power (comp_off:credit) — unlike
// checkAndCreateCompOffCredit above (system-triggered, always starts
// pending_approval), a credit created here is granted directly as
// 'approved': the caller already holds a permission specifically scoped to
// handing out comp-off, so there's no separate decision step left to make.
// No sourceAttendanceId (nullable — see the migration that relaxed it):
// there's no worked holiday/weekoff day behind a manually-granted credit.
async function createCompOffCredit({
  companyId,
  employeeId,
  earnedDate,
  expiryDate,
  reason,
  actorUserId,
  actorEmployeeId,
  scopedBrandIds,
}) {
  if (!employeeId) throw new HttpError(400, 'employeeId is required');
  if (!earnedDate) throw new HttpError(400, 'earnedDate is required');

  const employee = await db.Employee.findOne({ where: { id: employeeId, companyId } });
  if (!employee) throw new HttpError(404, 'Employee not found');
  // A brand-scoped caller (Brand Admin, Brand-level power) may only credit
  // their own Brand's employees — 404, not 403, same as employee writes.
  if (scopedBrandIds && !scopedBrandIds.some((brandId) => String(brandId) === String(employee.brandId))) {
    throw new HttpError(404, 'Employee not found');
  }

  const credit = await db.sequelize.transaction(async (t) => {
    const created = await db.CompOffCredit.create(
      {
        employeeId,
        sourceAttendanceId: null,
        earnedDate,
        status: 'approved',
        approverId: actorEmployeeId || null,
        approverUserId: actorUserId,
        expiryDate: expiryDate || null,
      },
      { transaction: t }
    );

    await recordApprovalDecision({
      companyId,
      requestType: 'comp_off_credit',
      requestId: created.id,
      action: 'granted',
      actorUserId,
      actorEmployeeId: actorEmployeeId || null,
      reason: reason || null,
      transaction: t,
    });

    return created;
  });

  await notifyUser({
    companyId,
    userId: employee.userId,
    type: 'approval_decision',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: 'You were credited a comp-off day',
    body: `Earned ${earnedDate}`,
  });

  return credit;
}

// companyId null is only ever passed for a manager's ?scope=reports list,
// where `employeeId` is already the exact (Group-bounded) set of their
// reports — possibly spread across several companies. An empty array must
// still filter to zero rows.
async function listCompOffCredits({ companyId, brandId, employeeId, status, search, limit, offset }) {
  const where = {};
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

  const { rows, count } = await db.CompOffCredit.findAndCountAll({
    distinct: true,
    where,
    limit,
    offset,
    order: [['earnedDate', 'DESC']],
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
      {
        model: db.User,
        as: 'approverUser',
        attributes: ['id', 'email'],
        include: [{ model: db.Employee, as: 'employee', attributes: ['id', 'name'] }],
      },
      MANAGER_APPROVAL_INCLUDE,
    ],
  });
  return { rows: await withEmployeePhoto(rows), count };
}

// companyId null looks the credit up in ANY company — only for a
// cross-company manager, whose access is proven against the credit's own
// snapshotted managerApprovals (middleware/approvalAccess.js). No status
// restriction — the history endpoint needs decided credits too.
async function getCompOffCreditById({ companyId, id }) {
  const credit = await db.CompOffCredit.findOne({
    where: { id },
    include: [
      {
        model: db.Employee,
        as: 'employee',
        where: companyId ? { companyId } : undefined,
        required: true,
        attributes: ['id', 'name', 'employeeCode', 'companyId', 'brandId', 'userId'],
      },
      MANAGER_APPROVAL_INCLUDE,
    ],
  });
  if (!credit) throw new HttpError(404, 'Comp-off credit not found');
  return credit;
}

async function getCompOffCreditForDecision({ companyId, id }) {
  const credit = await getCompOffCreditById({ companyId, id });
  if (credit.status !== 'pending_approval') throw new HttpError(409, 'Comp-off credit already decided');
  return credit;
}

async function notifyBypassedManagers(bypassed, credit, verb) {
  await notifyManagers(
    bypassed.map((approval) => approval.manager).filter(Boolean),
    {
      type: 'approval_decision',
      requestType: 'comp_off_credit',
      requestId: credit.id,
      title: 'A comp-off credit you were reviewing was already decided',
      body: `An admin ${verb} it directly — no action needed from you.`,
    }
  );
}

// ADMIN path — company/brand-wide comp_off:approve. Finalizes immediately,
// bypassing any manager who hasn't voted yet.
async function approveCompOffCredit({ companyId, id, approverId, approverUserId }) {
  const credit = await getCompOffCreditForDecision({ companyId, id });

  let bypassed = [];
  await db.sequelize.transaction(async (t) => {
    await credit.update(
      { status: 'approved', approverId: approverId || null, approverUserId, decisionMode: 'admin_override' },
      { transaction: t }
    );
    await recordApprovalDecision({
      companyId,
      requestType: 'comp_off_credit',
      requestId: credit.id,
      action: 'approved',
      actorUserId: approverUserId,
      actorEmployeeId: approverId || null,
      transaction: t,
    });
    bypassed = await bypassPendingManagerApprovals({
      ApprovalModel: db.CompOffCreditApproval,
      approvals: credit.managerApprovals,
      transaction: t,
    });
  });

  await notifyUser({
    companyId,
    userId: credit.employee.userId,
    type: 'approval_decision',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: 'Your comp-off credit was approved',
    body: `Earned ${credit.earnedDate}`,
  });
  await notifyBypassedManagers(bypassed, credit, 'approved');

  return credit;
}

// ADMIN path — see approveCompOffCredit.
async function rejectCompOffCredit({ companyId, id, approverId, approverUserId, reason }) {
  if (!reason || !reason.trim()) throw new HttpError(400, 'A reason is required to reject a comp-off credit');

  const credit = await getCompOffCreditForDecision({ companyId, id });

  let bypassed = [];
  await db.sequelize.transaction(async (t) => {
    await credit.update(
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
      requestType: 'comp_off_credit',
      requestId: credit.id,
      action: 'rejected',
      actorUserId: approverUserId,
      actorEmployeeId: approverId || null,
      reason: reason.trim(),
      transaction: t,
    });
    bypassed = await bypassPendingManagerApprovals({
      ApprovalModel: db.CompOffCreditApproval,
      approvals: credit.managerApprovals,
      transaction: t,
    });
  });

  await notifyUser({
    companyId,
    userId: credit.employee.userId,
    type: 'approval_decision',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: 'Your comp-off credit was rejected',
    body: reason.trim(),
  });
  await notifyBypassedManagers(bypassed, credit, 'rejected');

  return credit;
}

// MANAGER-CONSENSUS path — the caller is one of THIS credit's snapshotted
// managers (checked in compOff.routes.js and again here). One reject
// finalizes it as rejected; an approve finalizes only once every manager
// has approved. `companyId` is the CREDIT's company (the manager may be in
// another company of the Group); the controller runs this under it.
async function decideCompOffCreditAsManager({ companyId, id, managerEmployeeId, approverUserId, decision, reason }) {
  if (decision === 'rejected' && (!reason || !reason.trim())) {
    throw new HttpError(400, 'A reason is required to reject a comp-off credit');
  }

  const credit = await getCompOffCreditForDecision({ companyId, id });

  const myApproval = credit.managerApprovals.find(
    (approval) => String(approval.managerEmployeeId) === String(managerEmployeeId)
  );
  if (!myApproval) throw new HttpError(403, 'You are not one of the managers assigned to this comp-off credit');
  if (myApproval.status !== 'pending') throw new HttpError(409, 'You already decided this comp-off credit');

  const managerLabel = myApproval.manager?.name || myApproval.manager?.employeeCode || 'A manager';
  const trimmedReason = decision === 'rejected' ? reason.trim() : null;

  let vote;
  await db.sequelize.transaction(async (t) => {
    vote = await castManagerVote({
      ApprovalModel: db.CompOffCreditApproval,
      fkField: 'compOffCreditId',
      requestId: credit.id,
      myApproval,
      decision,
      reason: trimmedReason,
      transaction: t,
    });
    await recordApprovalDecision({
      companyId,
      requestType: 'comp_off_credit',
      requestId: credit.id,
      action: decision,
      actorUserId: approverUserId,
      actorEmployeeId: managerEmployeeId,
      reason: trimmedReason || undefined,
      transaction: t,
    });

    if (vote.outcome === 'rejected') {
      await credit.update(
        {
          status: 'rejected',
          approverId: managerEmployeeId,
          approverUserId,
          rejectionReason: trimmedReason,
          decisionMode: 'manager_consensus',
        },
        { transaction: t }
      );
    } else if (vote.outcome === 'approved') {
      await credit.update(
        { status: 'approved', approverId: managerEmployeeId, approverUserId, decisionMode: 'manager_consensus' },
        { transaction: t }
      );
    }
  });

  const userId = credit.employee.userId;
  if (vote.outcome === 'rejected') {
    await notifyUser({
      companyId,
      userId,
      type: 'approval_decision',
      requestType: 'comp_off_credit',
      requestId: credit.id,
      title: 'Your comp-off credit was rejected',
      body: `${managerLabel}: ${trimmedReason}`,
    });
  } else if (vote.outcome === 'approved') {
    await notifyUser({
      companyId,
      userId,
      type: 'approval_decision',
      requestType: 'comp_off_credit',
      requestId: credit.id,
      title: 'Your comp-off credit was approved',
      body:
        vote.total > 1
          ? `Earned ${credit.earnedDate} — all ${vote.total} of your managers approved it.`
          : `Earned ${credit.earnedDate}`,
    });
  } else {
    await notifyUser({
      companyId,
      userId,
      type: 'approval_progress',
      requestType: 'comp_off_credit',
      requestId: credit.id,
      title: `${managerLabel} approved your comp-off credit`,
      body: `${vote.approvedCount}/${vote.total} managers have approved — waiting on the rest.`,
    });
  }

  return credit;
}

// ADMIN-only (requireDecisionAccess('approve', { adminOnly: true })): reverts
// an approved credit — auto-detected and approved by managers/admin, or
// manually granted — so it can no longer be spent. Approval itself only
// flipped the status (no balance/attendance side effects), so 'revoked' is
// all there is to undo. A credit already spent on a leave ('used') is
// refused: revert that leave first (leaveRequest.service.js::
// revokeLeaveRequest), which puts the credit back to 'approved'. A reason is
// mandatory.
async function revokeCompOffCredit({ companyId, id, actorEmployeeId, actorUserId, reason }) {
  if (!reason || !reason.trim()) throw new HttpError(400, 'A reason is required to revert a comp-off credit');

  const credit = await getCompOffCreditById({ companyId, id });
  if (credit.status === 'used') {
    throw new HttpError(409, 'This comp-off has already been used for leave — revert that leave first');
  }
  if (credit.status !== 'approved') throw new HttpError(409, 'Only an approved comp-off credit can be reverted');

  await db.sequelize.transaction(async (t) => {
    await credit.update(
      { status: 'revoked', revokedAt: new Date(), revokedByUserId: actorUserId, revokeReason: reason.trim() },
      { transaction: t }
    );
    await recordApprovalDecision({
      companyId,
      requestType: 'comp_off_credit',
      requestId: credit.id,
      action: 'revoked',
      actorUserId,
      actorEmployeeId: actorEmployeeId || null,
      reason: reason.trim(),
      transaction: t,
    });
  });

  await notifyUser({
    companyId,
    userId: credit.employee.userId,
    type: 'approval_decision',
    requestType: 'comp_off_credit',
    requestId: credit.id,
    title: 'Your comp-off credit was reverted',
    body: `Earned ${credit.earnedDate}: ${reason.trim()}`,
  });

  return credit;
}

module.exports = {
  checkAndCreateCompOffCredit,
  createCompOffCredit,
  listCompOffCredits,
  getCompOffCreditById,
  approveCompOffCredit,
  rejectCompOffCredit,
  decideCompOffCreditAsManager,
  revokeCompOffCredit,
};
