'use strict';

// Pending requests must count against the balance at submission time.

const test = require('node:test');
const assert = require('node:assert/strict');
const { reset, db } = require('./fakeDb');

// Stubs set before the service is loaded (it destructures them on require).
require('../src/utils/workingDays').isWorkingDay = async () => true;
require('../src/utils/managerScope').getManagersForEmployee = async () => [];
require('../src/utils/notifications').notifyApprovers = async () => {};
require('../src/utils/notifications').notifyUser = async () => {};
require('../src/utils/managerApprovals').notifyManagers = async () => {};
const { createLeaveRequest } = require('../src/modules/leave/leaveRequest.service');

function setup({ quota = 2, isPaid = true, isUnlimited = false } = {}) {
  const t = reset();
  t.Company.insert({ id: 1, yearlyCycleStartMonth: 1 });
  const type = t.LeaveType.insert({ companyId: 1, name: 'Short Leave', code: 'SHORT', isPaid });
  const policy = t.LeavePolicy.insert({ companyId: 1, leaveTypeId: type.id, accrual: 'yearly', annualQuota: quota, isUnlimited });
  t.RosterGroupLeavePolicy.insert({ rosterGroupId: 1, leavePolicyId: policy.id, leaveTypeId: type.id });
  const emp = t.Employee.insert({ companyId: 1, rosterGroupId: 1, employmentType: 'full_time', dateOfJoining: '2020-01-01' });
  const reqs = { rows: [], n: 1 };
  db.LeaveRequest = {
    findAll: async ({ where }) => reqs.rows.filter((r) => {
      if (String(r.employeeId) !== String(where.employeeId)) return false;
      if (where.fromDate) {
        // overlap query: status IN (pending, approved), from <= toDate, to >= fromDate
        const [fromOp, toOp] = [where.fromDate, where.toDate];
        const lte = Object.getOwnPropertySymbols(fromOp)[0];
        const gte = Object.getOwnPropertySymbols(toOp)[0];
        return ['pending', 'approved'].includes(r.status) && r.fromDate <= fromOp[lte] && r.toDate >= toOp[gte];
      }
      if (r.status !== where.status) return false;
      const or = Object.getOwnPropertySymbols(where)[0];
      return where[or].some((w) => Object.entries(w).every(([k, v]) => (v === null ? r[k] == null : String(r[k]) === String(v))));
    }),
    create: async (v) => { const row = { id: reqs.n++, ...v }; reqs.rows.push(row); return row; },
  };
  db.LeaveRequestApproval = { bulkCreate: async () => [], findAll: async () => [] };
  return { t, type, emp, reqs };
}

const apply = (s, date) =>
  createLeaveRequest({ companyId: 1, employeeId: s.emp.id, leaveTypeId: s.type.id, fromDate: date, toDate: date, reason: 'x' });

test('2 balance: 3rd pending 1-day request is rejected', async () => {
  const s = setup({ quota: 2 });
  await apply(s, '2026-12-21');
  await apply(s, '2026-12-22');
  await assert.rejects(() => apply(s, '2026-12-23'), /Insufficient/);
  assert.equal(s.reqs.rows.length, 2);
});

test('rejected/cancelled requests free the balance again', async () => {
  const s = setup({ quota: 1 });
  const first = await apply(s, '2026-12-21');
  await assert.rejects(() => apply(s, '2026-12-22'), /Insufficient/);
  first.status = 'rejected';
  await apply(s, '2026-12-22');
});

test('unlimited and unpaid types are not limited', async () => {
  for (const opts of [{ isUnlimited: true }, { isPaid: false }]) {
    const s = setup({ quota: 1, ...opts });
    for (const d of ['21', '22', '23']) await apply(s, `2026-12-${d}`);
    assert.equal(s.reqs.rows.length, 3);
  }
});
