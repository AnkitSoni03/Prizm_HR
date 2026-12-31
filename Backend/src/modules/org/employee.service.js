'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const db = require('../../models');
const { rosterAllowedForBrand } = require('../../utils/rosterBrand');
const { runWithTenant } = require('../../config/tenant-context');
const { HttpError } = require('../../utils/errors');
const {
  ensureCustomRoleGrant,
  findCustomPowerRoles,
  customPowerRoleName,
  limitedGroupRoleName,
  limitedGroupRolePrefix,
  limitedBrandRoleName,
  limitedBrandRolePrefix,
  normalizeCompanyIds,
} = require('../../utils/customPowerSync');
const { checkGrantAuthority } = require('../../utils/powerAuthority');
const { POWER_CATALOG, POWER_KEYS, findPower, isCompanyLimitable } = require('../../config/powerCatalog');
const { buildObjectPath, uploadBuffer, getSignedDownloadUrl, deleteObject } = require('../../utils/gcs');
const { deleteFace: deleteRekognitionFace } = require('../../utils/rekognition');
const { getActiveRosterEntry } = require('../attendance/shiftRoster.service');
const { getActiveEmployeeShift } = require('../attendance/employeeShift.service');
const { dateOnly, toBusinessLocal } = require('../../utils/dateRange');
const { syncWeekOffLeaveForEmployee, syncWeekOffLeaveIfShiftless } = require('../leave/weekOffLeave.service');
const { assertManagersInGroup } = require('../../utils/managerScope');
const { syncPendingManagerApprovals } = require('../../utils/managerApprovals');
const { normalizeProbationPeriodDays, probationPeriodError, PERIOD_UNITS, PERIOD_EMPLOYMENT_TYPES } = require('../../utils/probation');
const { normalizeCycleStartMonth } = require('../../utils/leavePeriod');
const { sendProbationReminderForEmployee } = require('../../jobs/probationReminder.job');

const GENDER_VALUES = ['male', 'female', 'other'];

// photoUrl stores an internal GCS object path (private bucket), same
// convention as company_policies.file_url — never handed to the frontend
// directly. Every response mints a fresh, short-lived v4 signed URL as
// photoDownloadUrl instead. Falls back to null (not a throw) on a GCS
// hiccup so a signing outage never breaks an employee list/read.
async function withPhotoUrl(employee) {
  const plain = employee.toJSON ? employee.toJSON() : employee;
  if (!plain.photoUrl) return { ...plain, photoDownloadUrl: null };
  try {
    return { ...plain, photoDownloadUrl: await getSignedDownloadUrl(plain.photoUrl) };
  } catch (err) {
    console.error('Could not generate signed URL for employee photo:', err);
    return { ...plain, photoDownloadUrl: null };
  }
}

// When an employee has no explicit managerId, the "who's my manager" gap is
// filled in for display purposes only (My Profile, etc.) by whichever admin
// is actually responsible for them: their own Brand's Brand Admin if they're
// in a Brand, else the company's Company Admin. Purely cosmetic — this does
// NOT touch employee.managerId itself or the manager-based leave/OD approval
// routing (leaveRequest.service.js's requireDecisionAccess still only ever
// matches a real managerId), since Company Admin/Brand Admin already hold
// their own company/brand-wide approve grant independently — wiring this
// into approval routing too would just be redundant, not additive.
async function resolveEffectiveManager(employee) {
  // orgName names whichever Brand/Company the admin is being resolved for
  // ("ABC Admin") — never the admin's raw email, which isn't a meaningful
  // display name to another employee.
  async function findAdminUser(roleName, brandId, orgName) {
    const userRole = await db.UserRole.findOne({
      where: { companyId: employee.companyId, brandId: brandId ?? null },
      include: [
        { model: db.Role, as: 'role', where: { name: roleName }, attributes: [] },
        {
          model: db.User,
          as: 'user',
          attributes: ['id', 'email'],
          include: [{ model: db.Employee, as: 'employee', attributes: ['id', 'name'] }],
        },
      ],
      order: [['id', 'ASC']],
    });
    if (!userRole?.user) return null;
    return { id: userRole.user.id, name: userRole.user.employee?.name ?? `${orgName} Admin` };
  }

  if (employee.brandId) {
    const brandAdmin = await findAdminUser('Brand Admin', employee.brandId, employee.brand?.name ?? 'Brand');
    if (brandAdmin) return brandAdmin;
  }
  return findAdminUser('Company Admin', null, employee.company?.name ?? 'Company');
}

async function assertBelongsToCompany(model, id, companyId, label) {
  const row = await model.findOne({ where: { id, companyId } });
  if (!row) throw new HttpError(400, `${label} not found for this company`);
}

// Same company check, plus Brand isolation: Department/Designation/Roster
// Group now each carry their own optional brand_id (see utils/brandScope.js)
// — this employee may only be wired to one that's company-wide (brandId
// null) or belongs to that SAME employee's own Brand. Without this, an
// employee could be pointed at a sibling Brand's Department/Designation/
// Roster purely because both share a company, silently coupling the two
// Brands' org structures together. Exception: a company-level ("No Brand")
// employee may use any Brand's Roster (utils/rosterBrand.js).
async function assertOwnedByBrand(model, id, companyId, employeeBrandId, label) {
  const row = await model.findOne({ where: { id, companyId } });
  if (!row) throw new HttpError(400, `${label} not found for this company`);
  const allowed =
    model === db.RosterGroup
      ? rosterAllowedForBrand(row.brandId, employeeBrandId)
      : !row.brandId || String(row.brandId) === String(employeeBrandId ?? '');
  if (!allowed) {
    throw new HttpError(400, `${label} belongs to a different Brand than this employee's`);
  }
}

async function listEmployees({ limit, offset, companyId, brandId, departmentId, rosterGroupId, status, account, search, scopedBrandIds }) {
  const where = {};
  // Explicit companyId filter for callers whose tenant-scope hook is a
  // no-op (Super Admin's context is null — see CLAUDE.md's "tenant-scope
  // hook + system-level rows" gotcha). A brandId filter used to make this
  // safe by accident (brand ids are globally unique), but a brand-less
  // company's employees have no brandId to filter by, so this can no
  // longer be left implicit.
  if (companyId) where.companyId = companyId;
  // 'none' = the company-level employees with no Brand ("No Brand" filter).
  if (brandId === 'none') where.brandId = null;
  else if (brandId) where.brandId = brandId;
  // scopedBrandIds (rbac.middleware.js's requirePermission output) is the
  // real enforcement boundary for a brand-scoped caller (Brand Admin): an
  // explicit brandId is already validated by the middleware to be one of
  // theirs, but an *omitted* brandId used to fall through to every employee
  // in the company — real gap, since some pickers never pass a brandId at
  // all.
  if (scopedBrandIds) where.brandId = brandId || scopedBrandIds;
  if (departmentId) where.departmentId = departmentId;
  if (rosterGroupId) where.rosterGroupId = rosterGroupId;
  if (status) where.status = status;
  // Account (employees.is_active): 'active' | 'inactive'; anything else = both.
  if (account === 'active') where.isActive = true;
  else if (account === 'inactive') where.isActive = false;
  // Used by the Super Admin "Users" directory (no companyId filter — every
  // employee on the platform) to search by name or code without the
  // caller needing to know which company/brand an employee belongs to.
  if (search) {
    where[Op.or] = [
      { name: { [Op.iLike]: `%${search}%` } },
      { employeeCode: { [Op.iLike]: `%${search}%` } },
    ];
  }

  const { rows, count } = await db.Employee.findAndCountAll({
    where,
    limit,
    offset,
    order: [['id', 'ASC']],
  });
  return { rows: await Promise.all(rows.map(withPhotoUrl)), count };
}

// Includes brand/department/designation/manager names — the Employee role
// has no brand:read/department:read/designation:read of its own (unlike
// Company Admin, which resolves those names client-side from separate list
// endpoints), so the ESS "My Profile" page needs them pre-joined here.
//
// Also resolves today's shift the same way attendance actually does (CLAUDE.md
// rule 7, shiftRoster.service.js::getActiveRosterEntry / employeeShift.
// service.js::getActiveEmployeeShift): defaultShift is the employee's
// standing employee_shifts assignment, todayRoster is a published
// shift_rosters override for today if one exists. Both are surfaced
// separately (not collapsed into one "current shift") so My Profile can show
// *why* today's shift is what it is — e.g. "default: Morning, but today's
// roster puts you on Evening". No new permission needed: this rides the
// existing employee:read / employee:read_own gate on GET /employees/:id.
async function getEmployeeForRead(id) {
  const employee = await db.Employee.findOne({
    where: { id },
    include: [
      { model: db.Company, as: 'company', attributes: ['id', 'name'] },
      { model: db.Brand, as: 'brand', attributes: ['id', 'name'] },
      { model: db.Department, as: 'department', attributes: ['id', 'name'] },
      { model: db.Designation, as: 'designation', attributes: ['id', 'title'] },
      { model: db.Employee, as: 'manager', attributes: ['id', 'name', 'employeeCode'] },
      // Assigned HR (may be in a sibling company of the Group). The include
      // runs under the caller's tenant scope like `manager` above.
      { model: db.Employee, as: 'hrEmployee', attributes: ['id', 'name', 'employeeCode', 'companyId', 'brandId'] },
      // Any managers beyond the primary one above — see
      // utils/managerScope.js::getManagersForEmployee for the full
      // (manager + these) set the multi-manager leave-approval workflow
      // actually uses. Lets EmployeeDetailModal.tsx pre-check who's already
      // assigned, same shape as customRole's permissions below.
      {
        model: db.EmployeeManager,
        as: 'additionalManagerLinks',
        include: [{ model: db.Employee, as: 'manager', attributes: ['id', 'name', 'employeeCode'] }],
      },
      // Same reasoning as brand/department/designation above — an Employee
      // has no roster_group:read of their own to resolve this name
      // client-side, and My Profile now needs to show it (Roster drives
      // their shift/holidays/policies/leave entirely).
      { model: db.RosterGroup, as: 'rosterGroup', attributes: ['id', 'name'] },
      // Queued Roster for when the Probation/Intern period ends.
      { model: db.RosterGroup, as: 'nextRosterGroup', attributes: ['id', 'name'] },
      // Lets My Profile show whether the comp-off benefit is active for this
      // employee (see compOff.service.js::checkAndCreateCompOffCredit —
      // null here means they earn nothing on a holiday/week-off worked).
      { model: db.CompOffPolicy, as: 'compOffPolicy', attributes: ['id', 'name'] },
      // Lets EmployeeDetailModal.tsx pre-check which POWER_CATALOG keys are
      // already assigned when it opens, without a second round trip.
      {
        model: db.Role,
        as: 'customRole',
        attributes: ['id'],
        include: [{ model: db.Permission, as: 'permissions', attributes: ['code'] }],
      },
      // Lets EmployeeDetailModal.tsx show which email an employee currently
      // logs in with, and whether that login is active — needed for the
      // "transfer to another email" flow.
      { model: db.User, as: 'loginUser', attributes: ['id', 'email', 'isActive', 'status'] },
    ],
  });
  if (!employee) throw new HttpError(404, 'Employee not found');

  const today = dateOnly(new Date());
  const [roster, defaultAssignment, rosterGroupShiftLink] = await Promise.all([
    getActiveRosterEntry({ employeeId: id, rosterDate: today }),
    getActiveEmployeeShift({ employeeId: id, date: today }),
    // Third fallback resolveShiftForDate itself uses (attendance.service.js):
    // the Roster Group's own default Shift, for an employee with no roster
    // entry AND no employee_shifts row — the common case for anyone onboarded
    // straight onto a Roster Group with no per-employee shift override.
    employee.rosterGroupId
      ? db.RosterGroupShift.findOne({
          where: { rosterGroupId: employee.rosterGroupId },
          include: [{ model: db.Shift, as: 'shift' }],
        })
      : null,
  ]);

  function shiftSummary(shift) {
    if (!shift) return null;
    return {
      id: shift.id,
      name: shift.name,
      startTime: shift.startTime,
      endTime: shift.endTime,
      isNightShift: shift.isNightShift,
      weeklyOffDays: shift.weeklyOffDays,
      // Lets EmployeeFormModal.tsx/EmployeeDetailModal.tsx decide whether to
      // show the "Can't take leave" field — only meaningful when
      // weeklyOffDays is empty and weekOffLeaveEnabled is true.
      weekOffLeaveEnabled: shift.weekOffLeaveEnabled,
      weekOffLeaveBasisDays: shift.weekOffLeaveBasisDays,
    };
  }

  // Only resolved when there's no real manager — findAdminUser's two
  // queries are wasted work otherwise.
  const effectiveManager = employee.managerId ? null : await resolveEffectiveManager(employee);

  const withPhoto = await withPhotoUrl(employee);
  return {
    ...withPhoto,
    effectiveManager,
    defaultShift: shiftSummary(defaultAssignment?.shift ?? rosterGroupShiftLink?.shift ?? null),
    todayRoster: roster
      ? { id: roster.id, rosterDate: roster.rosterDate, shift: shiftSummary(roster.shift) }
      : null,
  };
}

// Mutations don't benefit from the tenant-scope hook (it only covers
// find/count/bulkUpdate/bulkDestroy, not instance .update()/.destroy() or
// .create()), so writes filter by companyId explicitly before touching a row.
// scopedBrandIds mirrors rbac.middleware.js's requirePermission output (same
// shape as holiday.service.js's getHolidayForWrite): null means a
// company-wide grant (Company Admin/HR Manager), an array means the caller
// only holds brand-scoped grants (Brand Admin) — in which case they may only
// touch an employee whose own brandId is one of theirs. Reported as 404
// rather than 403 so a Brand Admin probing another brand's employee ids
// can't distinguish "not found" from "not yours".
// companyId is null for both Super Admin and Group Admin (neither has a
// company of their own — same shape as brand.service.js::getBrandForWrite).
// The old `where: { id, companyId }` silently 404'd every write for Super
// Admin: with companyId null, Sequelize compiles that to `company_id IS
// NULL`, which no real employee ever matches. Looking up by id alone and
// only enforcing the company match when companyId is actually set fixes
// update/transfer/delete/setActive/assignPowers/photo-upload for Super
// Admin, while a company-scoped caller (whose companyId is never null) keeps
// the exact same enforcement as before. groupId is the Group Admin-specific
// case: with companyId null they'd otherwise skip scoping entirely (able to
// touch ANY employee platform-wide) — the employee's own Company's groupId
// must match instead.
async function getEmployeeForWrite({ companyId, id, scopedBrandIds, groupId }) {
  const employee = await db.Employee.findByPk(id);
  if (!employee) throw new HttpError(404, 'Employee not found');
  if (companyId !== null && companyId !== undefined && String(employee.companyId) !== String(companyId)) {
    throw new HttpError(404, 'Employee not found');
  }
  if ((companyId === null || companyId === undefined) && groupId) {
    const company = await db.Company.findOne({ where: { id: employee.companyId, groupId } });
    if (!company) throw new HttpError(404, 'Employee not found');
  }
  if (
    scopedBrandIds &&
    !scopedBrandIds.some((brandId) => String(brandId) === String(employee.brandId))
  ) {
    throw new HttpError(404, 'Employee not found');
  }
  return employee;
}

async function createEmployee({
  companyId,
  name,
  employeeCode,
  brandId,
  departmentId,
  designationId,
  managerId,
  hrEmployeeId,
  rosterGroupId,
  userId,
  dateOfJoining,
  dateOfBirth,
  gender,
  employmentType,
  workState,
  probationPeriodDays,
  probationPeriodUnit,
  nextRosterGroupId,
  yearlyCycleStartMonth,
}) {
  if (gender !== undefined && gender !== null && !GENDER_VALUES.includes(gender)) {
    throw new HttpError(400, `gender must be one of ${GENDER_VALUES.join(', ')}`);
  }
  const periodUnit = probationPeriodUnit || 'days';
  if (!PERIOD_UNITS.includes(periodUnit)) throw new HttpError(400, "probationPeriodUnit must be 'days' or 'months'");
  const periodDays = normalizeProbationPeriodDays(probationPeriodDays, periodUnit);
  if (Number.isNaN(periodDays)) throw new HttpError(400, probationPeriodError(periodUnit));
  const cycleStartMonth = normalizeCycleStartMonth(yearlyCycleStartMonth);
  if (Number.isNaN(cycleStartMonth)) throw new HttpError(400, 'yearlyCycleStartMonth must be a month number 1-12');
  const company = await db.Company.findByPk(companyId);
  if (!company) throw new HttpError(404, 'Company not found');
  // Brand-mode company: brandId is required, but an explicit `null` is the
  // deliberate "No Brand" choice — the employee sits at company level
  // (Company Admin / HR see them; Brand Admins don't). A missing / empty
  // brandId is still rejected, so nothing lands at company level by accident.
  if (company.usesBrands && brandId !== null && !brandId) {
    throw new HttpError(400, 'brandId is required for this company (send null for "No Brand")');
  }
  if (!company.usesBrands && brandId) {
    throw new HttpError(400, 'This company operates directly and does not use Brands');
  }

  if (brandId) await assertBelongsToCompany(db.Brand, brandId, companyId, 'Brand');
  // Department is no longer required at creation either — Super Admin's
  // minimal "name only" flow leaves it unset; Company Admin assigns it
  // later via transferEmployee, same deferred-setup shape as Roster.
  if (departmentId) await assertOwnedByBrand(db.Department, departmentId, companyId, brandId, 'Department');
  if (designationId) await assertOwnedByBrand(db.Designation, designationId, companyId, brandId, 'Designation');
  // A manager may be in any company of this company's Group (managerScope.js).
  if (managerId) await assertManagersInGroup({ employeeCompanyId: companyId, managerIds: [managerId] });
  // Assigned HR: name-only reference, any company of the Group (same rule as
  // managers). Only effect: deciding this employee's resignation.
  if (hrEmployeeId) await assertManagersInGroup({ employeeCompanyId: companyId, managerIds: [hrEmployeeId], label: 'HR' });
  if (rosterGroupId) await assertOwnedByBrand(db.RosterGroup, rosterGroupId, companyId, brandId, 'Roster Group');
  if (nextRosterGroupId) await assertOwnedByBrand(db.RosterGroup, nextRosterGroupId, companyId, brandId, 'Next Roster');

  // Roster is no longer a precondition for creating an employee — it can be
  // assigned any time afterward via shift_rosters (create/bulk-assign +
  // publish). Roster still matters for check-in shift resolution
  // (resolveShiftForDate: published roster > employee_shifts default), it's
  // just not a gate on onboarding anymore.

  // No auto-generated fallback: Super Admin's minimal "name only" flow
  // leaves this null on purpose — Company Admin/Brand Admin assign a real
  // code later (employeeCode is part of updateEmployee's UPDATABLE_FIELDS).
  try {
    const employee = await db.Employee.create({
      companyId,
      name,
      employeeCode: employeeCode || null,
      brandId: brandId || null,
      departmentId: departmentId || null,
      designationId: designationId || null,
      managerId: managerId || null,
      hrEmployeeId: hrEmployeeId || null,
      rosterGroupId: rosterGroupId || null,
      userId: userId || null,
      dateOfJoining: dateOfJoining || null,
      dateOfBirth: dateOfBirth || null,
      gender: gender || null,
      employmentType: employmentType || 'full_time',
      workState: workState || null,
      probationPeriodDays: periodDays ?? null,
      probationPeriodUnit: periodUnit,
      // Only meaningful while Probation/Intern — see
      // modules/org/probationConversion.service.js.
      nextRosterGroupId: PERIOD_EMPLOYMENT_TYPES.includes(employmentType) ? nextRosterGroupId || null : null,
      yearlyCycleStartMonth: cycleStartMonth ?? null,
      status: 'onboarding',
    });
    await syncWeekOffLeaveIfShiftless({ rosterGroupId: employee.rosterGroupId });
    // A period that's already inside the reminder window notifies now, not
    // at the next 9 AM run (best-effort, never throws).
    await sendProbationReminderForEmployee(employee.id);
    // A back-dated DOJ may already be past the period's end.
    if (employee.nextRosterGroupId) {
      await require('./probationConversion.service').convertIfDue(employee.id);
      await employee.reload();
    }
    return withPhotoUrl(employee);
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      throw new HttpError(409, 'employeeCode already in use for this company');
    }
    throw err;
  }
}

// brandId/departmentId are deliberately excluded here — changing those goes
// through transferEmployee (gated by the separate employee:transfer
// permission) so the two permission codes stay meaningful.
// employeeCode included: Super Admin's "name only" creation leaves it null,
// so Company Admin/Brand Admin need a way to set (or later correct) it —
// same PATCH /employees/:id endpoint every other field here already uses,
// gated by the employee:update permission they already hold.
// rosterGroupId is deliberately excluded here — changing it can leave a real
// leave balance behind (a Roster governs which LeavePolicy applies per leave
// type), so it now goes exclusively through rosterTransfer.service.js's
// changeEmployeeRoster (PATCH /employees/:id/roster), which makes the
// admin explicitly decide whether to carry the old Roster's balances
// forward instead of silently reassigning the field.
// weekOffLeaveBlockedDays: admin-only (this whole endpoint is employee:update-
// gated — an Employee's own ESS session has no write access here at all), so
// no separate permission code is needed. Optional and harmless to set on any
// employee — it only ever affects behavior for one on a 0-weekly-off +
// Week-Off-Leave-enabled roster (see leaveRequest.service.js::createLeaveRequest).
// nextRosterGroupId (the Roster queued for when Probation/Intern ends) and
// yearlyCycleStartMonth ("Yearly Roster Update" override) are plain fields —
// nothing moves until the period actually ends / the cycle comes round.
// Changing employmentType from Probation/Intern to anything else is the
// manual "confirm" — it goes through probationConversion.service.js so the
// leave period closes and any queued Roster is applied, same as the
// automatic switch.
const UPDATABLE_FIELDS = ['employeeCode', 'designationId', 'employmentType', 'status', 'dateOfJoining', 'dateOfBirth', 'gender', 'managerId', 'hrEmployeeId', 'userId', 'workState', 'weekOffLeaveBlockedDays', 'probationPeriodDays', 'probationPeriodUnit', 'nextRosterGroupId', 'yearlyCycleStartMonth'];

const EXIT_STATUSES = ['exited', 'archived'];

function isDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// The last working day an exit (status exited / archived, or switched off)
// needs: the one given, else the one already recorded; 400 when neither.
function exitDateFor(employee, given) {
  const value = given !== undefined && given !== null && given !== '' ? given : employee.lastWorkingDate;
  if (!value) throw new HttpError(400, 'Enter the last working day — salary is paid up to that date');
  if (!isDateString(value)) throw new HttpError(400, 'lastWorkingDate must be YYYY-MM-DD');
  if (employee.dateOfJoining && value < employee.dateOfJoining) {
    throw new HttpError(400, 'The last working day cannot be before the joining date');
  }
  return value;
}

// Payroll follows pay-relevant employee changes: months not locked yet are
// redone (and a final settlement made once the last day has come).
function syncPayrollAfterEmployeeChange(employee, before) {
  const { afterEmployeePayChange } = require('../payroll/payrollEngine');
  const changed = (field) => String(before[field] ?? '') !== String(employee[field] ?? '');
  if (changed('lastWorkingDate') || changed('dateOfJoining')) {
    const dates = [before.lastWorkingDate, employee.lastWorkingDate, before.dateOfJoining, employee.dateOfJoining].filter(Boolean).sort();
    afterEmployeePayChange(employee.id, dates[0] || null);
  } else if (changed('workState')) {
    afterEmployeePayChange(employee.id, null);
  }
}

async function updateEmployee({ companyId, id, updates, scopedBrandIds, actorUserId }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });
  const before = {
    dateOfJoining: employee.dateOfJoining,
    workState: employee.workState,
    lastWorkingDate: employee.lastWorkingDate,
  };

  const patch = {};
  for (const field of UPDATABLE_FIELDS) {
    if (updates[field] !== undefined) patch[field] = updates[field];
  }
  // Marking someone exited / archived asks for their last working day (pay
  // stops after it); making them current again clears it unless they're
  // still switched off.
  if (patch.status !== undefined && EXIT_STATUSES.includes(patch.status)) {
    patch.lastWorkingDate = exitDateFor(employee, updates.lastWorkingDate);
  } else if (patch.status !== undefined && employee.isActive) {
    patch.lastWorkingDate = null;
  } else if (updates.lastWorkingDate !== undefined && (EXIT_STATUSES.includes(employee.status) || !employee.isActive)) {
    patch.lastWorkingDate = exitDateFor(employee, updates.lastWorkingDate);
  }

  if (patch.gender !== null && patch.gender !== undefined && !GENDER_VALUES.includes(patch.gender)) {
    throw new HttpError(400, `gender must be one of ${GENDER_VALUES.join(', ')}`);
  }
  if (patch.managerId) {
    if (String(patch.managerId) === String(employee.id)) throw new HttpError(400, 'An employee cannot be their own manager');
    await assertManagersInGroup({ employeeCompanyId: employee.companyId, managerIds: [patch.managerId] });
  }
  if (patch.hrEmployeeId) {
    if (String(patch.hrEmployeeId) === String(employee.id)) throw new HttpError(400, 'An employee cannot be their own HR');
    await assertManagersInGroup({ employeeCompanyId: employee.companyId, managerIds: [patch.hrEmployeeId], label: 'HR' });
  }
  if (patch.hrEmployeeId === '') patch.hrEmployeeId = null;
  const hrChanged =
    patch.hrEmployeeId !== undefined && String(patch.hrEmployeeId ?? '') !== String(employee.hrEmployeeId ?? '');
  if (patch.designationId) await assertOwnedByBrand(db.Designation, patch.designationId, companyId, employee.brandId, 'Designation');
  if (patch.probationPeriodUnit !== undefined && !PERIOD_UNITS.includes(patch.probationPeriodUnit)) {
    throw new HttpError(400, "probationPeriodUnit must be 'days' or 'months'");
  }
  if (patch.probationPeriodDays !== undefined || patch.probationPeriodUnit !== undefined) {
    const unit = patch.probationPeriodUnit ?? employee.probationPeriodUnit ?? 'days';
    const amount = normalizeProbationPeriodDays(
      patch.probationPeriodDays !== undefined ? patch.probationPeriodDays : employee.probationPeriodDays,
      unit
    );
    if (Number.isNaN(amount)) throw new HttpError(400, probationPeriodError(unit));
    if (patch.probationPeriodDays !== undefined) patch.probationPeriodDays = amount;
  }
  if (patch.yearlyCycleStartMonth !== undefined) {
    patch.yearlyCycleStartMonth = normalizeCycleStartMonth(patch.yearlyCycleStartMonth);
    if (Number.isNaN(patch.yearlyCycleStartMonth)) throw new HttpError(400, 'yearlyCycleStartMonth must be a month number 1-12');
  }
  if (patch.nextRosterGroupId === '') patch.nextRosterGroupId = null;
  if (patch.nextRosterGroupId) {
    await assertOwnedByBrand(db.RosterGroup, patch.nextRosterGroupId, employee.companyId, employee.brandId, 'Next Roster');
  }
  // Leaving Probation/Intern by hand = confirming the employee (below).
  const confirmingTo =
    patch.employmentType !== undefined &&
    PERIOD_EMPLOYMENT_TYPES.includes(employee.employmentType) &&
    !PERIOD_EMPLOYMENT_TYPES.includes(patch.employmentType)
      ? patch.employmentType
      : null;
  if (confirmingTo) delete patch.employmentType;
  // Moving INTO Probation/Intern starts a fresh period — forget an old
  // confirmation date.
  if (patch.employmentType !== undefined && PERIOD_EMPLOYMENT_TYPES.includes(patch.employmentType) &&
      !PERIOD_EMPLOYMENT_TYPES.includes(employee.employmentType)) {
    patch.confirmedOn = null;
  }
  if (patch.weekOffLeaveBlockedDays !== undefined) {
    const days = patch.weekOffLeaveBlockedDays;
    if (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new HttpError(400, 'weekOffLeaveBlockedDays must be an array of integers 0-6');
    }
    patch.weekOffLeaveBlockedDays = [...new Set(days)].sort((a, b) => a - b);
  }

  try {
    await employee.update(patch);
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      throw new HttpError(409, 'employeeCode already in use for this company');
    }
    throw err;
  }

  if (confirmingTo) {
    const { confirmEmployee } = require('./probationConversion.service');
    await confirmEmployee({
      employeeId: employee.id,
      confirmedOn: dateOnly(toBusinessLocal()),
      employmentType: confirmingTo,
      actorUserId,
    });
    await employee.reload();
  } else if (
    employee.nextRosterGroupId &&
    (patch.nextRosterGroupId !== undefined || patch.probationPeriodDays !== undefined ||
      patch.probationPeriodUnit !== undefined || patch.dateOfJoining !== undefined)
  ) {
    // The period may already be over (shortened, back-dated DOJ, or a Roster
    // queued after the end) — switch now rather than at tomorrow's run.
    await require('./probationConversion.service').convertIfDue(employee.id);
    await employee.reload();
  }

  // Joining date / employment type / probation length set or corrected
  // after balances exist: move the current balances onto the right period
  // (else monthly accrual keeps counting from the old start). Best-effort.
  if (
    !confirmingTo &&
    (patch.dateOfJoining !== undefined || patch.employmentType !== undefined ||
      patch.probationPeriodDays !== undefined || patch.probationPeriodUnit !== undefined)
  ) {
    try {
      const { realignEmployeeLeaveBalances } = require('../leave/leaveBalance.service');
      await realignEmployeeLeaveBalances({ employeeId: employee.id });
    } catch (err) {
      console.error('[employee] leave balance realign failed', employee.id, err.message);
    }
  }

  if (patch.managerId !== undefined) {
    await syncPendingManagerApprovals({ companyId: employee.companyId, employeeId: employee.id });
  }

  // A pending resignation now has a (new) HR to decide it — tell them.
  if (hrChanged && employee.hrEmployeeId) {
    await require('./resignation.service').notifyHrOfPendingResignation(employee.id);
  }

  // Same as createEmployee: if this edit puts the employee inside the
  // Probation/Intern reminder window (period/DOJ/type changed), notify now.
  if (
    patch.probationPeriodDays !== undefined ||
    patch.probationPeriodUnit !== undefined ||
    patch.dateOfJoining !== undefined ||
    patch.employmentType !== undefined
  ) {
    await sendProbationReminderForEmployee(employee.id);
  }

  // A corrected dateOfJoining should immediately re-prorate an already-
  // existing "Week Off Leaves" balance for the current month, not sit stale
  // until some other trigger touches it — best-effort, logged-not-thrown so
  // a bug here can never block the actual employee edit from saving.
  if (patch.dateOfJoining !== undefined) {
    try {
      await syncWeekOffLeaveForEmployee({ employeeId: employee.id });
    } catch (err) {
      console.error('Week Off Leave resync after dateOfJoining change failed:', err);
    }
  }

  syncPayrollAfterEmployeeChange(employee, before);
  return withPhotoUrl(employee);
}

async function transferEmployee({ companyId, id, brandId, departmentId, scopedBrandIds }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });

  // A brand-scoped caller (Brand Admin) may only ever move an employee
  // within their own brand — changing brandId at all (including un-assigning
  // to company-level via null) would move the employee out of every brand
  // they're granted, so it's rejected outright rather than silently
  // no-op'd. Department-only transfers are unaffected.
  if (scopedBrandIds && brandId !== undefined) {
    const targetInScope =
      brandId !== null && scopedBrandIds.some((b) => String(b) === String(brandId));
    if (!targetInScope) {
      throw new HttpError(403, "Brand Admin cannot move an employee outside their own brand");
    }
  }

  const patch = {};
  // brandId === null is a deliberate "un-assign from Brand" (move to
  // company-level) rather than "not provided" — only `undefined` means the
  // caller isn't touching brand at all.
  if (brandId !== undefined) {
    if (brandId === null) {
      patch.brandId = null;
    } else {
      await assertBelongsToCompany(db.Brand, brandId, companyId, 'Brand');
      patch.brandId = brandId;
    }
  }
  if (departmentId) {
    // The RESULTING Brand (this same call's own brandId change, if any,
    // else the employee's current one) is what the target Department must
    // match — moving Brand and Department in one call must land on a
    // Department that's valid for the NEW Brand, not the old one.
    const resultingBrandId = brandId !== undefined ? brandId : employee.brandId;
    await assertOwnedByBrand(db.Department, departmentId, companyId, resultingBrandId, 'Department');
    patch.departmentId = departmentId;
  }

  await employee.update(patch);
  // A Brand-level power grant follows the employee to their new Brand (or
  // is dropped if they no longer have one).
  if (patch.brandId !== undefined) await ensureCustomRoleGrant({ employeeId: employee.id });

  return withPhotoUrl(employee);
}

// Permanently, irreversibly deletes an Employee and everything that belongs
// to them — a deliberate, explicitly-requested one-off exception to
// CLAUDE.md's "soft deletes only, never hard-delete" rule (not a pattern to
// copy elsewhere without the same explicit ask).
//
// Most of the cascade is handled by Postgres itself, not this function: the
// employee_id FK on attendance, attendance_regularizations, od_requests,
// leave_requests, leave_balances, comp_off_credits, employee_documents,
// document_upload_requests, employee_face_profiles, employee_shifts,
// salary_assignments, employee_payrolls, payroll_carry_adjustments,
// payslip_requests and leave_sandwich_days are all ON DELETE CASCADE — one
// `DELETE FROM employees` removes every one of those rows in a single
// statement (see the migrations for each table). Everything that only
// *references* this employee from the outside is ON DELETE SET NULL and
// equally automatic: direct reports' manager_id, a department's
// head_employee_id, other employees' approver_id on requests they decided,
// this employee's own roster slot (shift_rosters.employee_id — it becomes an
// "unassigned slot" rather than disappearing, same as before any employee is
// assigned to it), and their login's employees.user_id / users.employee_id.
//
// What's left for this function to do by hand:
//   1. GCS objects — Postgres knows nothing about the bucket, so photo,
//      documents, attendance videos, and face-profile photos are collected
//      before the DB delete and removed from the bucket after it commits.
//   2. approval_histories rows for this employee's own requests — requestId
//      is a polymorphic pointer (requestType + requestId), not a real FK, so
//      there's no automatic cascade to clean up after the request rows go.
//   3. The linked ESS login itself is deliberately soft-deleted + deactivated
//      rather than hard-deleted: approval_histories.actor_user_id is
//      NOT NULL/RESTRICT, so hard-deleting a User who ever approved someone
//      else's request would abort the whole transaction. Session/access rows
//      that are exclusively this user's own (UserRole, PasswordReset,
//      Notification) are hard-deleted — nothing else references those.
//      (Refresh tokens are stateless JWTs now, not DB rows — deleting the
//      User row itself is enough; there's nothing left to clean up here.)
async function deleteEmployeePermanently({ companyId, id, scopedBrandIds, groupId }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds, groupId });

  // paranoid: false — a soft-deleted row is still physically present and
  // will still be swept up by the DB cascade below, so its GCS object (or
  // approval-history trail) must be collected too, not skipped.
  const [documents, attendanceRows, faceProfile, leaveRequests, odRequests, regularizations, compOffCredits, resignations] =
    await Promise.all([
      db.EmployeeDocument.findAll({ where: { employeeId: id }, paranoid: false }),
      db.Attendance.findAll({ where: { employeeId: id }, paranoid: false }),
      db.EmployeeFaceProfile.findOne({ where: { employeeId: id }, paranoid: false }),
      db.LeaveRequest.findAll({ where: { employeeId: id }, attributes: ['id'], paranoid: false }),
      db.OdRequest.findAll({ where: { employeeId: id }, attributes: ['id'], paranoid: false }),
      db.AttendanceRegularization.findAll({ where: { employeeId: id }, attributes: ['id'], paranoid: false }),
      db.CompOffCredit.findAll({ where: { employeeId: id }, attributes: ['id'], paranoid: false }),
      db.Resignation.findAll({ where: { employeeId: id }, attributes: ['id'], paranoid: false }),
    ]);

  const gcsPaths = [];
  if (employee.photoUrl) gcsPaths.push(employee.photoUrl);
  for (const doc of documents) if (doc.fileUrl) gcsPaths.push(doc.fileUrl);
  for (const row of attendanceRows) {
    if (row.videoObjectPathCheckin) gcsPaths.push(row.videoObjectPathCheckin);
    if (row.videoObjectPathCheckout) gcsPaths.push(row.videoObjectPathCheckout);
  }
  if (faceProfile?.photoObjectPath) gcsPaths.push(faceProfile.photoObjectPath);
  if (faceProfile?.rekognitionFaceId) {
    await deleteRekognitionFace({ companyId, faceId: faceProfile.rekognitionFaceId });
  }

  const { userId, customRoleId } = employee;

  await db.sequelize.transaction(async (t) => {
    await db.ApprovalHistory.destroy({
      where: {
        companyId,
        [Op.or]: [
          { requestType: 'leave_request', requestId: { [Op.in]: leaveRequests.map((r) => r.id) } },
          { requestType: 'od_request', requestId: { [Op.in]: odRequests.map((r) => r.id) } },
          { requestType: 'attendance_regularization', requestId: { [Op.in]: regularizations.map((r) => r.id) } },
          { requestType: 'comp_off_credit', requestId: { [Op.in]: compOffCredits.map((r) => r.id) } },
          { requestType: 'resignation', requestId: { [Op.in]: resignations.map((r) => r.id) } },
        ],
      },
      force: true,
      transaction: t,
    });

    if (userId) {
      await db.Notification.destroy({ where: { userId }, force: true, transaction: t });
      await db.UserRole.destroy({ where: { userId }, force: true, transaction: t });
      await db.PasswordReset.destroy({ where: { userId }, force: true, transaction: t });
      const user = await db.User.findByPk(userId, { transaction: t });
      if (user) {
        await user.update({ isActive: false }, { transaction: t });
        await user.destroy({ transaction: t });
      }
    }

    // A login transfer still awaiting activation (auth.service.js::
    // transferEmployeeLogin) would otherwise survive as an activatable login
    // with no employee behind it.
    const pendingTransfers = await db.User.findAll({
      where: { employeeId: id, status: 'invited', ...(userId ? { id: { [Op.ne]: userId } } : {}) },
      transaction: t,
    });
    for (const pending of pendingTransfers) {
      await db.Invitation.update(
        { expiresAt: new Date() },
        { where: { email: pending.email, companyId: pending.companyId, acceptedAt: null }, transaction: t }
      );
      await pending.update({ isActive: false, employeeId: null }, { transaction: t });
      await pending.destroy({ transaction: t });
    }

    // The per-employee "Custom Powers" role (see assignEmployeePowers) is
    // exclusively this employee's — safe to remove outright rather than
    // leave it behind as dead, unassignable clutter.
    if (customRoleId) {
      await db.Role.destroy({ where: { id: customRoleId }, force: true, transaction: t });
    }
    await db.Role.destroy({
      where: {
        companyId: employee.companyId,
        [Op.or]: [
          { name: { [Op.in]: ['brand', 'group'].map((level) => customPowerRoleName(employee.id, level)) } },
          { name: { [Op.like]: `${limitedGroupRolePrefix(employee.id)}%` } },
          { name: { [Op.like]: `${limitedBrandRolePrefix(employee.id)}%` } },
        ],
      },
      force: true,
      transaction: t,
    });

    await employee.destroy({ force: true, transaction: t });
  });

  for (const objectPath of gcsPaths) {
    try {
      await deleteObject(objectPath);
    } catch (err) {
      console.error('Could not delete GCS object during employee permanent delete:', objectPath, err);
    }
  }
}

// Soft on/off toggle for an employee leaving/rejoining — never deletes the
// Employee row (CLAUDE.md: soft deletes only, and this isn't even a delete).
// Cascades to the linked ESS login (if any) in lockstep: deactivating an
// employee should immediately block their check-in/leave/etc. access, and
// reactivating (e.g. a rejoin) should restore it without a fresh invite.
// Gated by the same employee:update permission as the rest of this file's
// mutations — Company Admin/HR Manager/Brand Admin all already hold it.
async function setEmployeeActiveStatus({ companyId, id, scopedBrandIds, isActive, lastWorkingDate }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });
  const before = { dateOfJoining: employee.dateOfJoining, workState: employee.workState, lastWorkingDate: employee.lastWorkingDate };
  // Switching off = the employee left: pay stops after their last working
  // day. Switching back on clears it unless their status still says exited.
  let exitDate = employee.lastWorkingDate;
  if (!isActive) exitDate = exitDateFor(employee, lastWorkingDate);
  else if (!EXIT_STATUSES.includes(employee.status)) exitDate = null;
  await employee.update({ isActive, lastWorkingDate: exitDate });
  syncPayrollAfterEmployeeChange(employee, before);

  if (employee.userId) {
    const user = await db.User.findByPk(employee.userId);
    if (user) await user.update({ isActive });
  }

  return getEmployeeForRead(employee.id);
}

// Hand-picked, fully optional extra capabilities for one specific employee,
// independent of whatever base role (Employee, ...) they hold —
// see powerCatalog.js. Implemented as a dedicated per-employee custom Role
// (companyId-scoped, isSystem: false — the same extension point the Role
// model already supports but no other code exercises today) rather than a
// separate permission-override table, so the *entire* rest of the
// permission-resolution stack (getCurrentUser, rbac.middleware.js) needs no
// changes at all — it already unions permissions across every UserRole row
// a user holds.
// Current { powerKey: level } for an employee. Prefers the recorded
// custom_power_levels; for an employee whose powers predate levels (column
// null), derives the granted keys from their company-level customRole and
// reports them as 'company' — what every power meant back then.
async function getEmployeePowerLevels(employee) {
  if (employee.customPowerLevels && typeof employee.customPowerLevels === 'object') {
    return { ...employee.customPowerLevels };
  }
  if (!employee.customRoleId) return {};
  const role = await db.Role.findByPk(employee.customRoleId, {
    include: [{ model: db.Permission, as: 'permissions', attributes: ['code'] }],
  });
  const granted = new Set((role ? role.permissions : []).map((p) => p.code));
  const levels = {};
  for (const power of POWER_CATALOG) {
    if (power.permissionCodes.every((code) => granted.has(code))) levels[power.key] = 'company';
  }
  return levels;
}

// Normalizes the request body into { powerKey: level }. Accepts the new
// `powers: [{ key, level }]` shape, or the older `powerKeys: string[]`
// (treated as company level) so an un-updated client keeps working.
//
// Each entry may also carry `companyIds` for a Group-level power: an array =
// only those companies of the Group, null = every company, omitted = keep
// what it had (so a screen that doesn't show companies never resets them).
// Collected in `companyRequests` and resolved in resolvePowerCompanies.
// Same for `brandIds` on a Company-level power (chosen brands of the
// employee's company) → `brandRequests`, resolvePowerBrands.
function normalizeRequestedPowers({ powers, powerKeys }, companyRequests = {}, brandRequests = {}) {
  if (Array.isArray(powers)) {
    const levels = {};
    for (const entry of powers) {
      const key = entry && entry.key;
      if (!POWER_KEYS.has(key)) throw new HttpError(400, `Unknown power key: ${key}`);
      if (levels[key]) throw new HttpError(400, `Power listed twice: ${key}`);
      const level = entry.level || 'company';
      if (!findPower(key).levels.includes(level)) {
        throw new HttpError(400, `"${findPower(key).label}" can't be granted at ${level} level`);
      }
      levels[key] = level;
      if (entry.companyIds !== undefined) {
        if (entry.companyIds !== null && !Array.isArray(entry.companyIds)) {
          throw new HttpError(400, 'companyIds must be a list of companies or null');
        }
        if (Array.isArray(entry.companyIds) && level !== 'group') {
          throw new HttpError(400, `"${findPower(key).label}": companies can only be chosen at Group level`);
        }
        if (Array.isArray(entry.companyIds) && !isCompanyLimitable(findPower(key))) {
          throw new HttpError(400, `"${findPower(key).label}" at Group level always covers the whole Group`);
        }
        companyRequests[key] = entry.companyIds;
      }
      if (entry.brandIds !== undefined) {
        if (entry.brandIds !== null && !Array.isArray(entry.brandIds)) {
          throw new HttpError(400, 'brandIds must be a list of brands or null');
        }
        if (Array.isArray(entry.brandIds) && level !== 'company') {
          throw new HttpError(400, `"${findPower(key).label}": brands can only be chosen at Company level`);
        }
        brandRequests[key] = entry.brandIds;
      }
    }
    return levels;
  }
  const keys = Array.isArray(powerKeys) ? powerKeys : [];
  const unknownKeys = keys.filter((key) => !POWER_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new HttpError(400, `Unknown power key(s): ${unknownKeys.join(', ')}`);
  }
  return Object.fromEntries(keys.map((key) => [key, 'company']));
}

// { powerKey: [companyId, ...] } for every Group-level power limited to some
// companies, after this save. Omitted companyIds keep the previous list
// (only while the power stays at Group level); every id must be a company of
// the employee's own Group.
async function resolvePowerCompanies(employee, requested, companyRequests, previous, previousCompanies) {
  const wanted = {};
  for (const [key, level] of Object.entries(requested)) {
    if (level !== 'group' || !isCompanyLimitable(findPower(key))) continue;
    let ids;
    if (companyRequests[key] !== undefined) ids = companyRequests[key];
    else if (previous[key] === 'group') ids = previousCompanies[key] || null;
    else ids = null;
    if (ids === null) continue;
    if (ids.length === 0) throw new HttpError(400, `"${findPower(key).label}": choose at least one company`);
    if (ids.some((cid) => !/^\d+$/.test(String(cid)))) throw new HttpError(400, 'Invalid company id');
    wanted[key] = normalizeCompanyIds(ids);
  }
  if (Object.keys(wanted).length === 0) return {};

  const company = await db.Company.findByPk(employee.companyId, { attributes: ['id', 'groupId'] });
  if (!company || !company.groupId) {
    throw new HttpError(400, "This employee's company isn't part of a Group, so companies can't be chosen");
  }
  const groupCompanies = await db.Company.findAll({ where: { groupId: company.groupId }, attributes: ['id'] });
  const inGroup = new Set(groupCompanies.map((c) => Number(c.id)));
  for (const [key, ids] of Object.entries(wanted)) {
    if (ids.some((cid) => !inGroup.has(cid))) {
      throw new HttpError(400, `"${findPower(key).label}": every chosen company must be in this employee's Group`);
    }
  }
  return wanted;
}

// { powerKey: [brandId, ...] } for every Company-level power limited to some
// brands, after this save — same rules as resolvePowerCompanies; every id
// must be a brand of the employee's own company.
async function resolvePowerBrands(employee, requested, brandRequests, previous, previousBrands) {
  const wanted = {};
  for (const [key, level] of Object.entries(requested)) {
    if (level !== 'company') continue;
    let ids;
    if (brandRequests[key] !== undefined) ids = brandRequests[key];
    else if (previous[key] === 'company') ids = previousBrands[key] || null;
    else ids = null;
    if (ids === null) continue;
    if (ids.length === 0) throw new HttpError(400, `"${findPower(key).label}": choose at least one brand`);
    if (ids.some((bid) => !/^\d+$/.test(String(bid)))) throw new HttpError(400, 'Invalid brand id');
    wanted[key] = normalizeCompanyIds(ids);
  }
  if (Object.keys(wanted).length === 0) return {};

  const brands = await runWithTenant({ companyId: null }, () =>
    db.Brand.findAll({ where: { companyId: employee.companyId }, attributes: ['id'] })
  );
  const own = new Set(brands.map((b) => Number(b.id)));
  for (const [key, ids] of Object.entries(wanted)) {
    if (ids.some((bid) => !own.has(bid))) {
      throw new HttpError(400, `"${findPower(key).label}": every chosen brand must belong to this employee's company`);
    }
  }
  return wanted;
}

// Replaces an employee's powers wholesale, each at its own scope level
// (see utils/customPowerSync.js for the one-Role-per-level layout). Every
// added, removed, or re-levelled power is checked against the caller's own
// authority (utils/powerAuthority.js) — an entry left exactly as it was is
// not re-checked, so e.g. a Brand Admin can save Brand-level changes on an
// employee who also holds a Company-level power a Company Admin granted,
// without being able to alter or remove that one.
async function assignEmployeePowers({ companyId, groupId, id, powers, powerKeys, scopedBrandIds, auth }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds, groupId });
  const companyRequests = {};
  const brandRequests = {};
  const requested = normalizeRequestedPowers({ powers, powerKeys }, companyRequests, brandRequests);
  const previous = await getEmployeePowerLevels(employee);
  const previousCompanies = employee.customPowerCompanies || {};
  const requestedCompanies = await resolvePowerCompanies(employee, requested, companyRequests, previous, previousCompanies);
  const sameCompanies = (key) =>
    JSON.stringify(requestedCompanies[key] || null) === JSON.stringify(previousCompanies[key] || null);
  const previousBrands = employee.customPowerBrands || {};
  const requestedBrands = await resolvePowerBrands(employee, requested, brandRequests, previous, previousBrands);
  const sameBrands = (key) =>
    JSON.stringify(requestedBrands[key] || null) === JSON.stringify(previousBrands[key] || null);

  for (const [key, level] of Object.entries(requested)) {
    if (level === 'brand' && !employee.brandId) {
      throw new HttpError(400, `"${findPower(key).label}" can't be Brand level — this employee has no Brand`);
    }
  }

  const touched = new Set([...Object.keys(requested), ...Object.keys(previous)]);
  for (const key of touched) {
    if (requested[key] === previous[key] && sameCompanies(key) && sameBrands(key)) continue;
    const power = findPower(key);
    if (!power) continue;
    // Adding/re-levelling needs authority at the new level; removing or
    // narrowing someone else's grant needs authority at the old one.
    for (const level of [requested[key], previous[key]].filter(Boolean)) {
      // eslint-disable-next-line no-await-in-loop
      const reason = await checkGrantAuthority(auth, power, level, employee.brandId);
      if (reason) throw new HttpError(403, reason);
    }
  }

  // Codes per level; a code shared by two powers at different levels is
  // simply granted at both (the RBAC union resolves to the wider one).
  // A Group-level power limited to chosen companies goes in a Role of its
  // own (codesByLimitedKey), not the shared "(group)" one.
  const codesByLevel = { brand: new Set(), company: new Set(), group: new Set() };
  // Same for a Company-level power limited to chosen brands
  // (codesByBrandLimitedKey).
  const codesByLimitedKey = {};
  const codesByBrandLimitedKey = {};
  for (const [key, level] of Object.entries(requested)) {
    if (level === 'group' && requestedCompanies[key]) {
      codesByLimitedKey[key] = [...findPower(key).permissionCodes];
      continue;
    }
    if (level === 'company' && requestedBrands[key]) {
      codesByBrandLimitedKey[key] = [...findPower(key).permissionCodes];
      continue;
    }
    findPower(key).permissionCodes.forEach((code) => codesByLevel[level].add(code));
  }
  const allCodes = [
    ...new Set([
      ...Object.values(codesByLevel).flatMap((set) => [...set]),
      ...Object.values(codesByLimitedKey).flat(),
      ...Object.values(codesByBrandLimitedKey).flat(),
    ]),
  ];
  const permissions = allCodes.length > 0 ? await db.Permission.findAll({ where: { code: { [Op.in]: allCodes } } }) : [];
  const permissionIdByCode = new Map(permissions.map((p) => [p.code, p.id]));

  const employeeCompanyId = employee.companyId;

  await db.sequelize.transaction(async (t) => {
    const roles = await findCustomPowerRoles(employee, t);

    for (const level of ['brand', 'company', 'group']) {
      const codes = [...codesByLevel[level]];
      let role = roles[level];
      if (!role && codes.length === 0) continue;

      // A brand/group level left with no powers is removed outright, grant
      // included — an empty group-level grant would otherwise still count as
      // "holds a group power" for the X-Acting-Company-Id check and the
      // /auth/me company switcher. (The company-level role is kept, as
      // before: employees.custom_role_id points at it.)
      if (role && codes.length === 0 && level !== 'company') {
        await db.UserRole.destroy({ where: { roleId: role.id }, force: true, transaction: t });
        await db.RolePermission.destroy({ where: { roleId: role.id }, force: true, transaction: t });
        await role.destroy({ force: true, transaction: t });
        continue;
      }

      if (!role) {
        const roleName = customPowerRoleName(employee.id, level);
        try {
          role = await db.Role.create(
            {
              companyId: employeeCompanyId,
              name: roleName,
              isSystem: false,
              description: `Per-employee custom powers (${level} level)`,
            },
            { transaction: t }
          );
        } catch (err) {
          if (err.name === 'SequelizeUniqueConstraintError') {
            // Race: another concurrent assignment for the same employee beat
            // this one to the find-or-create (same pattern as
            // leaveBalance.service.js::getOrCreateBalance).
            role = await db.Role.findOne({ where: { companyId: employeeCompanyId, name: roleName }, transaction: t });
          } else {
            throw err;
          }
        }
        if (level === 'company') await employee.update({ customRoleId: role.id }, { transaction: t });
      }

      // Hard delete — role_permissions is paranoid but (unlike every other
      // model in this app) never actually soft-deleted anywhere else in the
      // codebase. A normal .destroy() would leave a dead row occupying the
      // (role_id, permission_id) composite PK, silently no-op'ing a later
      // re-grant of the same power.
      await db.RolePermission.destroy({ where: { roleId: role.id }, force: true, transaction: t });
      const rows = codes
        .filter((code) => permissionIdByCode.has(code))
        .map((code) => ({ roleId: role.id, permissionId: permissionIdByCode.get(code) }));
      if (rows.length > 0) await db.RolePermission.bulkCreate(rows, { transaction: t });
    }

    // Limited Roles (Group level → chosen companies, Company level → chosen
    // brands): one per power, removed when the power is gone or no longer
    // limited.
    const limitedKinds = [
      { existing: roles.groupLimited || {}, codesByKey: codesByLimitedKey, nameFor: limitedGroupRoleName, what: 'group level, chosen companies' },
      { existing: roles.brandLimited || {}, codesByKey: codesByBrandLimitedKey, nameFor: limitedBrandRoleName, what: 'company level, chosen brands' },
    ];
    for (const { existing, codesByKey, nameFor, what } of limitedKinds) {
      for (const [key, role] of Object.entries(existing)) {
        if (codesByKey[key]) continue;
        await db.UserRole.destroy({ where: { roleId: role.id }, force: true, transaction: t });
        await db.RolePermission.destroy({ where: { roleId: role.id }, force: true, transaction: t });
        await role.destroy({ force: true, transaction: t });
      }
      for (const [key, codes] of Object.entries(codesByKey)) {
        let role = existing[key];
        if (!role) {
          [role] = await db.Role.findOrCreate({
            where: { companyId: employeeCompanyId, name: nameFor(employee.id, key) },
            defaults: { isSystem: false, description: `Per-employee custom power (${what}): ${key}` },
            transaction: t,
          });
        }
        await db.RolePermission.destroy({ where: { roleId: role.id }, force: true, transaction: t });
        const rows = codes
          .filter((code) => permissionIdByCode.has(code))
          .map((code) => ({ roleId: role.id, permissionId: permissionIdByCode.get(code) }));
        if (rows.length > 0) await db.RolePermission.bulkCreate(rows, { transaction: t });
      }
    }

    await employee.update(
      {
        customPowerLevels: requested,
        customPowerCompanies: Object.keys(requestedCompanies).length > 0 ? requestedCompanies : null,
        customPowerBrands: Object.keys(requestedBrands).length > 0 ? requestedBrands : null,
      },
      { transaction: t }
    );

    // Creates/re-scopes the UserRole grant per level for an employee who
    // already has an ESS login; one invited later gets them at activation
    // (auth.service.js::activateAccount).
    await ensureCustomRoleGrant({ employeeId: employee.id, transaction: t });
  });

  const updated = await getEmployeeForRead(employee.id);
  return updated;
}

// Replaces this employee's set of ADDITIONAL managers wholesale — the
// primary manager_id field (the "Manager" select) is untouched here, set
// separately via the existing updateEmployee, same as always. Powers the
// Employee Detail Modal's "Additional Managers" picker and the
// multi-manager leave-approval workflow (see
// utils/managerScope.js::getManagersForEmployee, which unions this table
// with manager_id into the full manager set).
async function setEmployeeManagers({ companyId, id, managerIds, scopedBrandIds }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });

  const ids = [...new Set((Array.isArray(managerIds) ? managerIds : []).map(String))].filter(
    (managerId) => managerId !== String(employee.id)
  );
  // Any company of the employee's own Group — see utils/managerScope.js.
  await assertManagersInGroup({ employeeCompanyId: employee.companyId, managerIds: ids });

  await db.sequelize.transaction(async (t) => {
    // Hard delete — same reasoning as assignEmployeePowers's RolePermission
    // wipe above: a soft-deleted row would leave the paranoid-unique
    // (employee_id, manager_id) slot un-reusable for a later re-add.
    await db.EmployeeManager.destroy({ where: { employeeId: employee.id }, force: true, transaction: t });
    if (ids.length > 0) {
      await db.EmployeeManager.bulkCreate(
        ids.map((managerId) => ({ companyId: employee.companyId, employeeId: employee.id, managerId })),
        { transaction: t }
      );
    }
  });

  // Pending requests pick up the new manager set (see managerApprovals.js).
  await syncPendingManagerApprovals({ companyId: employee.companyId, employeeId: employee.id });

  return getEmployeeForRead(employee.id);
}

// Replaces this employee's photo wholesale — any previous photo is
// best-effort deleted from the bucket first so orphaned objects don't
// accumulate, same pattern as companyPolicy.service.js::uploadPolicyAttachment.
// Optional, per the caller's request — an employee with no photo is a
// perfectly valid, expected state, never backfilled or required.
async function uploadEmployeePhoto({ companyId, id, scopedBrandIds, buffer, originalName, mimeType }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });

  if (employee.photoUrl) {
    try {
      await deleteObject(employee.photoUrl);
    } catch (err) {
      console.error('Could not delete previous employee photo:', err);
    }
  }

  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const destination = buildObjectPath({
    companyId,
    resource: 'employee-photos',
    resourceId: employee.id,
    fileName: `${crypto.randomUUID()}-${safeName}`,
  });
  await uploadBuffer({ buffer, destination, contentType: mimeType });

  await employee.update({ photoUrl: destination });
  return withPhotoUrl(employee);
}

async function removeEmployeePhoto({ companyId, id, scopedBrandIds }) {
  const employee = await getEmployeeForWrite({ companyId, id, scopedBrandIds });

  if (employee.photoUrl) {
    try {
      await deleteObject(employee.photoUrl);
    } catch (err) {
      console.error('Could not delete employee photo:', err);
    }
    await employee.update({ photoUrl: null });
  }

  return withPhotoUrl(employee);
}

// Bulk "Assign HR" from the Employees list — same employee:update gate and
// company/brand scoping as a single PATCH, applied to every id. All-or-
// nothing: any id outside the caller's reach 404s the whole call before
// anything is written.
async function bulkAssignHr({ companyId, employeeIds, hrEmployeeId, scopedBrandIds, groupId }) {
  const ids = [...new Set((Array.isArray(employeeIds) ? employeeIds : []).map(String))];
  if (ids.length === 0) throw new HttpError(400, 'employeeIds is required');
  if (ids.length > 1000) throw new HttpError(400, 'Too many employees in one call (max 1000)');

  const employees = [];
  for (const id of ids) {
    employees.push(await getEmployeeForWrite({ companyId, id, scopedBrandIds, groupId }));
  }

  const hrId = hrEmployeeId ? String(hrEmployeeId) : null;
  if (hrId) {
    if (ids.includes(hrId)) throw new HttpError(400, 'An employee cannot be their own HR');
    for (const companyIdOfEmployee of new Set(employees.map((e) => String(e.companyId)))) {
      await assertManagersInGroup({ employeeCompanyId: companyIdOfEmployee, managerIds: [hrId], label: 'HR' });
    }
  }

  const changed = employees.filter((e) => String(e.hrEmployeeId ?? '') !== String(hrId ?? ''));
  for (const employee of changed) {
    await employee.update({ hrEmployeeId: hrId });
  }
  if (hrId) {
    const resignationService = require('./resignation.service');
    for (const employee of changed) {
      await resignationService.notifyHrOfPendingResignation(employee.id);
    }
  }
  return { updated: changed.length };
}

module.exports = {
  bulkAssignHr,
  listEmployees,
  getEmployeeForRead,
  getEmployeeForWrite,
  createEmployee,
  updateEmployee,
  transferEmployee,
  deleteEmployeePermanently,
  setEmployeeActiveStatus,
  assignEmployeePowers,
  setEmployeeManagers,
  uploadEmployeePhoto,
  removeEmployeePhoto,
};
