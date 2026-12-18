'use strict';

// "Approve Leave / OD / Comp-Off" power at Group level, limited to chosen
// companies. The Team Approvals page's "All employees" view (and Approve /
// Reject on it) must appear in a company ONLY if that company was chosen —
// the employee's own company included. Runs the real list + approve
// middleware of the leave / OD / comp-off routers offline (tests/fakeDb.js).
// Run: cd Backend && node --test tests/

process.env.JWT_SECRET = 'test-secret-only';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { db, reset, matches } = require('./fakeDb');
const { runWithTenant } = require('../src/config/tenant-context');
const { grantWhere } = require('../src/middleware/rbac.middleware');
const { findPower } = require('../src/config/powerCatalog');

// ── In-memory grants (same shape as tests/rbac.test.js) ────────────────
let grants = [];
function grantQuery(where, include) {
  const code = include?.[0]?.include?.[0]?.where?.code;
  return grants.filter((g) => matches(g, where) && (!code || g.codes.includes(code)));
}
db.UserRole.findOne = async ({ where, include } = {}) => grantQuery(where, include)[0] || null;
db.UserRole.findAll = async ({ where, include } = {}) => grantQuery(where, include);

// Items the approve middleware loads (any company).
const items = new Map();
const loadItem = async ({ id }) => {
  const item = items.get(String(id));
  if (!item) throw Object.assign(new Error('not found'), { status: 404 });
  return item;
};
require('../src/modules/leave/leaveRequest.service').getLeaveRequestForDecision = loadItem;
require('../src/modules/attendance/odRequest.service').getOdRequestForDecision = loadItem;
require('../src/modules/leave/compOff.service').getCompOffCreditById = loadItem;

const ROUTERS = {
  leave_request: require('../src/modules/leave/leaveRequest.routes'),
  od_request: require('../src/modules/attendance/odRequest.routes'),
  comp_off: require('../src/modules/leave/compOff.routes'),
};
function handler(router, method, routePath) {
  const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods[method]);
  assert.ok(layer, `${method} ${routePath} route exists`);
  return layer.route.stack[0].handle; // the access middleware, before the controller
}

function call(mw, { auth, params = {}, query = {} }) {
  return new Promise((resolve, reject) => {
    const req = { auth, params, query, body: {}, headers: {}, get: () => undefined };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    const run = () =>
      Promise.resolve(
        mw(req, res, (err) => (err ? resolve({ status: err.status || 500, error: err }) : resolve({ status: 'next', req })))
      ).catch(reject);
    runWithTenant({ companyId: auth.companyId }, run);
  });
}

// Group 10 = companies 1 (employee's home), 2, 5.
const HOME = 1;
const USER = 1;
const EMPLOYEE = 100;
const BASE_EMPLOYEE_CODES = [
  'leave_request:read_own', 'leave_request:read_reports', 'leave_request:approve_reports', 'leave_request:reject_reports',
  'od_request:read_own', 'od_request:read_reports', 'od_request:approve_reports', 'od_request:reject_reports',
  'comp_off:read_own', 'comp_off:read_reports', 'comp_off:approve_reports', 'comp_off:reject_reports',
];
const POWER_CODES = findPower('approve_requests').permissionCodes;

function world(chosenCompanies) {
  grants = [];
  items.clear();
  const t = reset();
  for (const id of [1, 2, 5]) t.Company.insert({ id, groupId: 10, status: 'active' });
  // Base Employee role (own company), and the limited power's own Role grant
  // exactly as utils/customPowerSync.js writes it.
  grants.push({ userId: USER, companyId: HOME, groupId: null, brandId: null, allowedCompanyIds: null, codes: BASE_EMPLOYEE_CODES });
  grants.push({ userId: USER, companyId: HOME, groupId: 10, brandId: null, allowedCompanyIds: chosenCompanies, codes: POWER_CODES });
  // One pending item per company, from an employee the caller doesn't manage.
  let n = 1;
  for (const companyId of [1, 2, 5]) {
    for (const domain of Object.keys(ROUTERS)) {
      items.set(`${domain}-${companyId}`, {
        id: n++, employeeId: 900 + companyId,
        // Has a manager (not the caller) — no-manager items are covered by
        // tests/no-manager-approval.test.js.
        employee: { companyId, brandId: null }, managerApprovals: [{ managerEmployeeId: 555, status: 'pending' }],
      });
    }
  }
}

// auth as requireAuth leaves it: home, or acting in a sibling company.
const authIn = (companyId) =>
  companyId === HOME
    ? { userId: USER, companyId: HOME, groupId: null, employeeId: EMPLOYEE }
    : { userId: USER, companyId, groupId: null, employeeId: EMPLOYEE, homeCompanyId: HOME };

// The permissions /auth/me returns there (auth.service.js::loadCurrentUser
// uses the same grantWhere).
async function permissionsIn(companyId) {
  const rows = await db.UserRole.findAll({ where: grantWhere(authIn(companyId)) });
  return new Set(rows.flatMap((r) => r.codes));
}

let fe;
test.before(async () => {
  fe = await import(pathToFileURL(path.join(__dirname, '../../Frontend/src/utils/approvalScopes.ts')).href);
});

async function check(companyId, expectAllEmployees) {
  const perms = await permissionsIn(companyId);
  const where = companyId === HOME ? 'own company' : `company ${companyId}`;
  for (const [domain, router] of Object.entries(ROUTERS)) {
    const scopes = fe.availableScopes((c) => perms.has(c), domain);
    // Page: which view it opens on.
    assert.equal(
      fe.defaultScope(scopes),
      expectAllEmployees ? 'company' : companyId === HOME ? 'reports' : null,
      `${domain} in ${where}: default view`
    );
    // Server: "All employees" list.
    const list = await call(handler(router, 'get', '/'), { auth: authIn(companyId), query: { scope: 'company' } });
    if (expectAllEmployees) {
      assert.equal(list.status, 'next', `${domain} in ${where}: All employees list`);
    } else if (list.status === 'next') {
      // comp-off falls back to the caller's OWN credits rather than 403 —
      // fine, as long as it never widens to everyone's.
      const own = list.req.compOffEmployeeScope ?? list.req.leaveRequestEmployeeScope ?? list.req.odRequestEmployeeScope;
      assert.equal(own, EMPLOYEE, `${domain} in ${where}: narrowed to own records only`);
    } else {
      assert.equal(list.status, 403, `${domain} in ${where}: All employees list refused`);
    }
    // Server: approve another employee's pending item in that company.
    const item = items.get(`${domain}-${companyId}`);
    items.set(String(item.id), item);
    const approve = await call(handler(router, 'patch', '/:id/approve'), { auth: authIn(companyId), params: { id: item.id } });
    if (expectAllEmployees) {
      assert.equal(approve.status, 'next', `${domain} in ${where}: approve allowed`);
      assert.equal(approve.req.decision.mode, 'admin');
    } else {
      assert.notEqual(approve.status, 'next', `${domain} in ${where}: approve refused`);
    }
  }
}

test('power for own company + another: All employees + Approve in both', async () => {
  world([1, 2]);
  await check(1, true);
  await check(2, true);
});

test('power only for other companies: own company stays My team only, others work', async () => {
  world([2, 5]);
  await check(1, false);
  await check(2, true);
  await check(5, true);
});

test('power only for own company: works at home, nothing in siblings', async () => {
  world([1]);
  await check(1, true);
  // Acting into a sibling isn't even allowed by requireAuth (see rbac.test.js);
  // even if it were, no grant counts there.
  const perms = await permissionsIn(2);
  assert.equal(perms.has('leave_request:read'), false);
});

test('power for all companies (no limit): works everywhere', async () => {
  world(null);
  await check(1, true);
  await check(2, true);
  await check(5, true);
});

test('own company still offers My team as a second view for a manager-approver', async () => {
  world([1, 2]);
  const perms = await permissionsIn(HOME);
  assert.deepEqual(fe.availableScopes((c) => perms.has(c), 'leave_request'), ['reports', 'company']);
});
