'use strict';

// Manual leave-balance edits must leave a complete, unchangeable history.

const test = require('node:test');
const assert = require('node:assert/strict');
const { reset, db } = require('./fakeDb');
const { bulkAdjustLeaveBalances, adjustLeaveBalance } = require('../src/modules/leave/leaveBalance.service');
const { listLeaveBalanceLogs } = require('../src/modules/leave/leaveBalanceLog.service');

const RealLog = db.LeaveBalanceLog;

function setup({ roles = ['HR Manager'] } = {}) {
  const t = reset();
  t.Company.insert({ id: 1 });
  const emp = t.Employee.insert({ companyId: 1, brandId: 5, dateOfJoining: '2020-01-01' });
  const type = t.LeaveType.insert({ companyId: 1, name: 'Casual Leave' });
  const row = t.LeaveBalance.insert({
    employeeId: emp.id, leaveTypeId: type.id, year: 2026, periodStart: '2026-01-01', periodEnd: '2026-12-31',
    allotted: '10.00', used: '3.00', balance: '7.00',
  });
  const logs = [];
  db.LeaveBalanceLog = {
    create: async (v, o) => { assert.ok(o.transaction); logs.push({ id: logs.length + 1, ...v }); },
    findAndCountAll: async ({ where }) => {
      const rows = logs.filter((l) => l.companyId === where.companyId && l.employeeId === where.employeeId);
      return { rows, count: rows.length };
    },
  };
  db.User.findByPk = async (id) => ({ id, email: 'hr@example.com', employee: { name: 'Priya' } });
  db.UserRole.findAll = async () => roles.map((name) => ({ role: { name } }));
  const edit = (values, extra = {}) =>
    bulkAdjustLeaveBalances({
      companyId: 1, employeeId: emp.id, actorUserId: 9,
      adjustments: [{ id: row.id, leaveTypeId: type.id, year: 2026, month: null, ...values }],
      ...extra,
    });
  return { emp, type, row, logs, edit };
}

test('records before, after, who and reason', async () => {
  const { row, logs, edit } = setup();
  const { changes } = await edit({ allotted: 12, used: 4 }, { reason: '  Correction ' });
  assert.equal(changes.length, 1);
  assert.equal(row.balance, 8);
  assert.equal(logs.length, 1);
  const { previousAllotted, newAllotted, previousUsed, newUsed, previousBalance, newBalance } = logs[0];
  assert.deepEqual([previousAllotted, newAllotted, previousUsed, newUsed, previousBalance, newBalance], [10, 12, 3, 4, 7, 8]);
  assert.equal(logs[0].leaveTypeName, 'Casual Leave');
  assert.equal(logs[0].actorUserId, 9);
  assert.equal(logs[0].actorName, 'Priya');
  assert.equal(logs[0].actorRole, 'HR Manager');
  assert.equal(logs[0].reason, 'Correction');
});

test('reason is optional; an unchanged save records nothing', async () => {
  const { logs, edit } = setup();
  await edit({ allotted: 11 });
  assert.equal(logs[0].reason, null);
  await edit({ allotted: 11 });
  assert.equal(logs.length, 1);
});

test('power holder is labelled as such', async () => {
  const { logs, edit } = setup({ roles: ['Employee', 'Custom Powers – 4'] });
  await edit({ allotted: 11 });
  assert.equal(logs[0].actorRole, 'Employee with power');
});

test('single adjust is recorded too', async () => {
  const { emp, type, logs } = setup();
  const year = new Date().getFullYear();
  await adjustLeaveBalance({ companyId: 1, employeeId: emp.id, leaveTypeId: type.id, year, allotted: 20, actorUserId: 9 });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].newAllotted, 20);
});

test('invalid number or too long reason is refused, nothing saved', async () => {
  const { row, logs, edit } = setup();
  await assert.rejects(edit({ allotted: 'abc' }), (e) => e.status === 400);
  await assert.rejects(edit({ allotted: 11 }, { reason: 'x'.repeat(501) }), (e) => e.status === 400);
  assert.equal(row.allotted, '10.00');
  assert.equal(logs.length, 0);
});

test('another brand or company can neither edit nor read history', async () => {
  const { emp, logs, edit } = setup();
  await assert.rejects(edit({ allotted: 11 }, { scopedBrandIds: [6] }), (e) => e.status === 404);
  await assert.rejects(edit({ allotted: 11 }, { companyId: 2 }), (e) => e.status === 404);
  assert.equal(logs.length, 0);
  await edit({ allotted: 11 }, { scopedBrandIds: ['5'] });
  const read = (o) => listLeaveBalanceLogs({ companyId: 1, employeeId: emp.id, limit: 20, offset: 0, ...o });
  assert.equal((await read({ scopedBrandIds: [5] })).count, 1);
  await assert.rejects(read({ scopedBrandIds: [6] }), (e) => e.status === 404);
  await assert.rejects(read({ companyId: 2 }), (e) => e.status === 404);
  await assert.rejects(read({ companyId: null }), (e) => e.status === 404);
});

test('history entries cannot be updated or deleted through the model', async () => {
  const entry = RealLog.build({ id: 1, reason: 'a' }, { isNewRecord: false });
  await assert.rejects(entry.update({ reason: 'b' }, { validate: false }), /cannot be changed/);
  await assert.rejects(entry.destroy(), /cannot be changed/);
  await assert.rejects(RealLog.update({ reason: 'b' }, { where: { id: 1 }, validate: false }), /cannot be changed/);
  await assert.rejects(RealLog.destroy({ where: { id: 1 }, force: true }), /cannot be changed/);
});
