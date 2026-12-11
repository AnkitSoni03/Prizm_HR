'use strict';

// The curated list of hand-pickable "powers" an admin (Company Admin/HR
// Manager/Brand Admin, anyone holding employee:update) can optionally grant
// to a specific Employee, independent of their base role. Each bundle's
// `permissionCodes` are unioned into that employee's dedicated custom Role
// (see employee.service.js::assignEmployeePowers) — this file is the single
// source of truth, consumed both by the assignment endpoint (validation)
// and by GET /powers (so the frontend never hardcodes a copy that could
// drift).
//
// `holiday:read` and `company_policy:read` are already broadly granted to
// every base role (see the permission seeders).
const POWER_CATALOG = [
  {
    key: 'roster',
    levels: ['brand', 'company', 'group'],
    label: 'Create & Assign Roster',
    description:
      'Create Rosters, and create/edit/assign the Shift, Holidays, Company Policies, Leave Types, and Leave Policy that go with them.',
    // Roster is the container everything an employee's day-to-day setup now
    // depends on (see leaveBalance.service.js::resolveLeavePolicy /
    // workingDays.js::isHoliday — both roster-exclusive, no company-wide
    // fallback). Holding this power means full read/write across the whole
    // bundle: the Roster itself, plus every entity a Roster can have linked
    // to it. shift:read/roster_group:read/leave_policy:read aren't broadly
    // granted to Employee already (unlike holiday:read/company_policy:read),
    // so they're listed explicitly here. employee:read is needed to browse
    // the employee directory when bulk-assigning a Roster to people, same
    // rationale as the document_verification bundle below. leave_type:create
    // covers the "+ Add Leave Type" shortcut on the Add Leave Policy form
    // (LeavePolicyFormModal.tsx) — creating the leave policies a Roster
    // needs shouldn't be blocked on a leave type that doesn't exist yet.
    // The *:read codes below (holiday, company_policy, leave_type, brand) are
    // already on the Employee base role in the holder's OWN company, but at
    // Group level — working in a sibling company — ONLY the power's own codes
    // count (rbac.middleware.js::grantWhere), so every page this power opens
    // must be fully covered here or it shows "Access restricted" / fails to
    // load there.
    permissionCodes: [
      'roster_group:create', 'roster_group:read', 'roster_group:update', 'roster_group:delete',
      'shift:read', 'shift:create', 'shift:update', 'shift:delete',
      'holiday:create', 'holiday:update', 'holiday:delete',
      'company_policy:create', 'company_policy:update', 'company_policy:delete',
      'leave_policy:read', 'leave_policy:create', 'leave_policy:update',
      'leave_type:read', 'leave_type:create', 'leave_type:update', 'leave_type:delete',
      'holiday:read', 'company_policy:read',
      'employee:read', 'brand:read',
    ],
  },
  {
    key: 'approve_requests',
    levels: ['brand', 'company', 'group'],
    label: 'Approve Leave / OD / Comp-Off',
    description: "Approve or reject employees' leave and on-duty requests, and their comp-off credits.",
    permissionCodes: [
      'leave_request:read', 'leave_request:approve', 'leave_request:reject',
      'od_request:read', 'od_request:approve', 'od_request:reject',
      'comp_off:read', 'comp_off:approve', 'comp_off:reject',
    ],
  },
  {
    key: 'document_verification',
    levels: ['brand', 'company', 'group'],
    label: 'Document Verification',
    description: "View any employee's documents and mark them verified.",
    // The "Document Verification" page has to browse/filter the employee
    // directory to pick whose documents to review — employee:read/
    // department:read/brand:read are needed for that (Company Admin/HR
    // Manager already hold these broadly as part of their role, which is
    // why this gap pattern keeps recurring for narrowly-scoped Employee
    // powers — see assign_comp_off below for the same shape).
    permissionCodes: [
      'employee_document:read', 'employee_document:verify',
      'employee:read', 'department:read', 'brand:read', 'designation:read',
    ],
  },
  {
    key: 'assign_comp_off',
    levels: ['brand', 'company', 'group'],
    label: 'Assign Comp-Off',
    description:
      'Manually credit a comp-off day to any employee (credited immediately, no separate approval needed), plus manage Comp-Off Policies and enroll employees into one.',
    // POST /leave/comp-off (compOff.service.js::createCompOffCredit) grants
    // a credit directly as 'approved', so this bundle deliberately does NOT
    // include comp_off:approve/reject (those stay part of the broader,
    // company-wide approve_requests bundle above — unrelated concern: this
    // is about creating credits, not deciding ones already pending).
    // employee:read/department:read/brand:read are needed to browse/filter
    // the employee directory to pick who to credit, same recurring gap as
    // document_verification below. comp_off:read lets the
    // holder see the Comp-Off Credits list to check what's already been
    // granted. comp_off_policy:* is the separate "Comp Off Setting" page
    // (policy CRUD + per-employee enrollment, which drives *automatic*
    // comp-off earning on a worked holiday/weekoff) — bundled in here too
    // since both are "comp-off administration" from the holder's point of
    // view, even though they're unrelated mechanisms server-side (manual
    // grant vs. auto-detection eligibility).
    permissionCodes: [
      'comp_off:credit', 'comp_off:read',
      'comp_off_policy:create', 'comp_off_policy:read', 'comp_off_policy:update',
      'comp_off_policy:delete', 'comp_off_policy:assign',
      'employee:read', 'department:read', 'brand:read',
    ],
  },
  {
    key: 'attendance',
    levels: ['brand', 'company', 'group'],
    label: 'Attendance Records & Board',
    description: "View and export every employee's attendance (Records + Board), and correct day statuses.",
    // attendance:update is the Records page's bulk "Change Status" (brand-
    // scoped server-side, attendance.service.js::bulkSetAttendanceStatus);
    // leave_type:read feeds its "Leave" status option. The rest let the
    // pages' Brand/Department filters load — see the roster bundle above
    // for why reads are listed explicitly.
    permissionCodes: [
      'attendance:read', 'attendance:update',
      'leave_type:read', 'employee:read', 'brand:read', 'department:read',
    ],
  },
  {
    key: 'manage_employees',
    levels: ['brand', 'company', 'group'],
    label: 'Manage Employees',
    description:
      'Add employees, edit their details and managers, change Department/Roster, and send their ESS login invite.',
    // No employee:delete (a permanent hard delete — admins only). Holding
    // employee:update through THIS power does not let the holder assign
    // powers to anyone (employee.routes.js::requirePowerAssignAccess), so a
    // power can never be used to hand out more powers.
    permissionCodes: [
      'employee:read', 'employee:create', 'employee:update', 'employee:transfer',
      'user:invite',
      'brand:read', 'department:read', 'designation:read', 'roster_group:read',
    ],
  },
  {
    key: 'assign_leaves',
    levels: ['brand', 'company', 'group'],
    label: 'Assign Leaves',
    description: "View and adjust employees' leave balances (from the Employees page → Leaves tab).",
    permissionCodes: [
      'leave_balance:read', 'leave_balance:adjust',
      'leave_type:read', 'employee:read', 'brand:read', 'department:read', 'designation:read',
    ],
  },
  {
    key: 'run_payroll',
    label: 'Manage Payroll',
    // Brand = own brand's payroll, Company = own company + its brands, Group
    // = every company of the Group (modules/payroll/payrollAccess.js). As
    // with every power, nobody grants wider than they hold
    // (utils/powerAuthority.js) — Group level only by Group Admin / Super Admin.
    levels: ['brand', 'company', 'group'],
    // Group level can be limited to chosen companies like any other power
    // (user_roles.allowed_company_ids -> payrollAccess.js `allowedCompanyIds`):
    // such a manager only reaches those companies' employees, salaries,
    // templates and items, and can't edit Group-wide templates / items.
    description:
      'Create salary templates and deductions, assign gross salary, add bonuses, generate and share payslips — for the chosen level (Brand, Company or whole Group).',
    // The payroll pages use their own employee/company pickers
    // (/payroll/employees, /payroll/companies), so nothing else is needed.
    permissionCodes: ['payroll:manage'],
  },
];

const POWER_KEYS = new Set(POWER_CATALOG.map((power) => power.key));

// Group level can be limited to chosen companies of the Group
// (employees.custom_power_companies) unless a power sets
// `companyLimitable: false`.
const isCompanyLimitable = (power) => power.companyLimitable !== false;

// Scope a power can be granted at, narrowest first:
//   brand   — only the employee's own Brand (a UserRole with brand_id set)
//   company — every Brand in the employee's company (brand_id NULL)
//   group   — every company in the employee's Group (group_id set; used in a
//             sibling company via the X-Acting-Company-Id header, see
//             middleware/auth.middleware.js)
const POWER_LEVELS = ['brand', 'company', 'group'];

function findPower(key) {
  return POWER_CATALOG.find((p) => p.key === key) || null;
}

function permissionCodesForKeys(powerKeys) {
  const codes = new Set();
  for (const key of powerKeys) {
    const power = POWER_CATALOG.find((p) => p.key === key);
    if (power) power.permissionCodes.forEach((code) => codes.add(code));
  }
  return [...codes];
}

module.exports = { POWER_CATALOG, POWER_KEYS, POWER_LEVELS, findPower, permissionCodesForKeys, isCompanyLimitable };
