'use strict';

// "Approve Leave / OD / Comp-Off" power vs employees with NO manager.
//   A = power holder, B = employee without a manager, C = employee with one.
// A may see both, but decide (approve / reject / revert) only C's items;
// B's are for real admins (Company Admin, HR Manager, Brand Admin, Group
// Admin). Runs the real access middleware offline (tests/fakeDb.js).
// Run: cd Backend && node --test tests/

process.env.JWT_SECRET = 'test-secret-only';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Op } = require('sequelize');
const { db, reset, matches } = require('./fakeDb');
const { runWithTenant } = require('../src/config/tenant-context');
const { holdsOutsidePowers } = require('../src/middleware/rbac.middleware');
const { notifyApprovers } = require('../src/utils/notifications');
const { findPower } = require('../src/config/powerCatalog');

// ── In-memory grants; each carries its role's name ─────────────────────
let grants = [];
function roleNameOk(name, where) {
  const notLike = where?.name?.[Op.notLike];
  if (!notLike) return true;
  return !name.startsWith(notLike.replace(/%$/, ''));
}
function grantQuery(where, include) {
  const roleWhere = include?.[0]?.where;
  const code = include?.[0]?.include?.[0]?.where?.code;
  return grants.filter(
    (g) => matches(g, where) && roleNameOk(g.roleName, roleWhere) && (!code || g.codes.includes(code))
  );
}
db.UserRole.findOne = async ({ where, include } = {}) => grantQuery(where, include)[0] || null;
db.UserRole.findAll = async ({ where, include } = {}) => grantQuery(where, include);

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
  return layer.route.stack[0].handle;
}
function call(mw, { auth, params = {}, query = {} }) {
  return new Promise((resolve, reject) => {
    const req = { auth, params, query, body: {}, headers: {}, get: () => undefined };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    runWithTenant({ companyId: auth.companyId }, () =>
      Promise.resolve(
        mw(req, res, (err) => (err ? resolve({ status: err.status || 500, error: err }) : resolve({ status: 'next', req })))
      ).catch(reject)
    );
  });
}

const POWER_CODES = findPower('approve_requests').permissionCodes;
const ADMIN_CODES = Object.keys(ROUTERS).flatMap((d) => [`${d}:read`, `${d}:approve`, `${d}:reject`]);
const EMPLOYEE_CODES = Object.keys(ROUTERS).flatMap((d) => [`${d}:read_own`, `${d}:read_reports`, `${d}:approve_reports`, `${d}:reject_reports`]);

const A = { user: 1, employee: 100 }; // power holder, home company 1
const ADMIN = { user: 2, employee: null }; // Company Admin of company 1
const BRAND_ADMIN = { user: 3, employee: null }; // Brand Admin of brand 7 (company 1)

function world({ powerLevel = 'company' } = {}) {
  grants = [];
  items.clear();
  const t = reset();
  for (const id of [1, 2]) t.Company.insert({ id, groupId: 10, status: 'active' });
  grants.push({ userId: A.user, companyId: 1, groupId: null, brandId: null, allowedCompanyIds: null, roleName: 'Employee', codes: EMPLOYEE_CODES });
  grants.push({
    userId: A.user, companyId: 1, brandId: null, allowedCompanyIds: null,
    groupId: powerLevel === 'group' ? 10 : null,
    roleName: powerLevel === 'group' ? `Custom Powers – ${A.employee} (group)` : `Custom Powers – ${A.employee}`,
    codes: POWER_CODES,
  });
  grants.push({ userId: ADMIN.user, companyId: 1, groupId: null, brandId: null, allowedCompanyIds: null, roleName: 'Company Admin', codes: ADMIN_CODES });
  grants.push({ userId: BRAND_ADMIN.user, companyId: 1, groupId: null, brandId: 7, allowedCompanyIds: null, roleName: 'Brand Admin', codes: ADMIN_CODES });
}

// B (no manager) and C (one manager) items, in company `companyId`, brand 7.
let nextId = 1;
function addItems(domain, companyId, status = 'pending') {
  const b = { id: nextId++, status, employeeId: 201, employee: { companyId, brandId: 7 }, managerApprovals: [] };
  const c = {
    id: nextId++, status, employeeId: 202, employee: { companyId, brandId: 7 },
    managerApprovals: [{ managerEmployeeId: 555, status: 'pending' }],
  };
  items.set(String(b.id), b);
  items.set(String(c.id), c);
  return { b, c };
}

const authOf = (who, companyId = 1) => ({
  userId: who.user, companyId, groupId: null, employeeId: who.employee,
  ...(companyId !== 1 ? { homeCompanyId: 1 } : {}),
});

async function decide(who, domain, action, item, companyId = 1) {
  const routePath = action === 'revoke' ? '/:id/revoke' : `/:id/${action}`;
  return call(handler(ROUTERS[domain], 'patch', routePath), { auth: authOf(who, companyId), params: { id: item.id } });
}

for (const domain of Object.keys(ROUTERS)) {
  test(`${domain}: power holder can decide C (has manager) but not B (no manager)`, async () => {
    world();
    const { b, c } = addItems(domain, 1);
    for (const action of ['approve', 'reject']) {
      const onC = await decide(A, domain, action, c);
      assert.equal(onC.status, 'next', `${action} C allowed`);
      assert.equal(onC.req.decision.mode, 'admin');
      const onB = await decide(A, domain, action, b);
      assert.equal(onB.status, 403, `${action} B refused`);
      assert.equal(onB.body.code, 'NO_MANAGER_ADMIN_ONLY');
    }
  });

  test(`${domain}: power holder can't revert B's approved item, can revert C's`, async () => {
    world();
    const { b, c } = addItems(domain, 1, 'approved');
    assert.equal((await decide(A, domain, 'revoke', c)).status, 'next');
    assert.equal((await decide(A, domain, 'revoke', b)).body?.code, 'NO_MANAGER_ADMIN_ONLY');
  });

  test(`${domain}: power holder can still SEE everyone (All employees list)`, async () => {
    world();
    const list = await call(handler(ROUTERS[domain], 'get', '/'), { auth: authOf(A), query: { scope: 'company' } });
    assert.equal(list.status, 'next');
  });

  test(`${domain}: Company Admin and Brand Admin decide B as before`, async () => {
    world();
    const { b, c } = addItems(domain, 1);
    for (const who of [ADMIN, BRAND_ADMIN]) {
      for (const item of [b, c]) {
        const r = await decide(who, domain, 'approve', item);
        assert.equal(r.status, 'next');
        assert.equal(r.req.decision.mode, 'admin');
      }
    }
  });

  test(`${domain}: Group-level power acting in a sibling company — same rule`, async () => {
    world({ powerLevel: 'group' });
    const { b, c } = addItems(domain, 2);
    assert.equal((await decide(A, domain, 'approve', c, 2)).status, 'next');
    assert.equal((await decide(A, domain, 'approve', b, 2)).body?.code, 'NO_MANAGER_ADMIN_ONLY');
  });
}

test('someone holding the power AND a real admin role can decide B', async () => {
  world();
  grants.push({ userId: A.user, companyId: 1, groupId: null, brandId: null, allowedCompanyIds: null, roleName: 'HR Manager', codes: ['leave_request:approve'] });
  const { b } = addItems('leave_request', 1);
  assert.equal((await decide(A, 'leave_request', 'approve', b)).status, 'next');
});

test('holdsOutsidePowers: Brand Admin only for their own brand', async () => {
  world();
  const auth = authOf(BRAND_ADMIN);
  assert.equal(await holdsOutsidePowers(auth, 'leave_request:approve', 7), true);
  assert.equal(await holdsOutsidePowers(auth, 'leave_request:approve', 8), false);
  assert.equal(await holdsOutsidePowers(authOf(A), 'leave_request:approve', 7), false, 'power only');
});

test('notifications: B\'s request skips the power holder; C\'s reaches them', async () => {
  world();
  const sent = [];
  db.Notification.create = async (row) => {
    sent.push(row.userId);
    return { toJSON: () => row };
  };
  const base = { companyId: 1, brandId: 7, code: 'leave_request:approve', type: 'approval_pending', requestType: 'leave_request', requestId: 1, title: 't' };
  await notifyApprovers({ ...base, adminOnly: true });
  assert.deepEqual(sent.sort(), [ADMIN.user, BRAND_ADMIN.user].sort());
  sent.length = 0;
  await notifyApprovers({ ...base, adminOnly: false });
  assert.deepEqual(sent.sort(), [A.user, ADMIN.user, BRAND_ADMIN.user].sort());
});

test('page: buttons only where the server allows', async () => {
  const fe = await import(pathToFileURL(path.join(__dirname, '../../Frontend/src/utils/approvalScopes.ts')).href);
  const powerPerms = [...POWER_CODES, ...EMPLOYEE_CODES];
  const powerAdmin = EMPLOYEE_CODES; // adminPermissions: only the Employee role's codes
  const noMgr = [];
  const withMgr = [{ managerEmployeeId: 555 }];
  assert.equal(fe.canDecideAsAdmin(withMgr, 'leave_request:approve', powerPerms, powerAdmin), true);
  assert.equal(fe.canDecideAsAdmin(noMgr, 'leave_request:approve', powerPerms, powerAdmin), false);
  assert.equal(fe.blockedForNoManager(noMgr, 'leave_request:approve', powerPerms, powerAdmin), true, 'shows view-only note');
  assert.equal(fe.blockedForNoManager(withMgr, 'leave_request:approve', powerPerms, powerAdmin), false);
  // Real admin
  assert.equal(fe.canDecideAsAdmin(noMgr, 'leave_request:approve', ADMIN_CODES, ADMIN_CODES), true);
  // Plain employee (no power): nothing to block, no note
  assert.equal(fe.blockedForNoManager(noMgr, 'leave_request:approve', EMPLOYEE_CODES, EMPLOYEE_CODES), false);
});
