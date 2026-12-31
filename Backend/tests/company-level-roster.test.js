'use strict';

// A company-level ("No Brand") employee may use any Brand's Roster in their
// company, and gets that Brand's holidays with it. Brands stay separate from
// each other. In-memory models only (fakeDb), never a real database.

const test = require('node:test');
const assert = require('node:assert/strict');
const { db, reset, matches } = require('./fakeDb');
const employees = require('../src/modules/org/employee.service');
const { changeEmployeeRoster } = require('../src/modules/org/rosterTransfer.service');
const { isHoliday } = require('../src/utils/workingDays');
const { rosterAllowedForBrand, holidayAppliesTo } = require('../src/utils/rosterBrand');
const { sendHolidayReminders } = require('../src/jobs/holidayReminder.job');

const CO = 1;
const TECH = 11;
const OTHER = 12;
const rosters = [
  { id: 31, companyId: CO, brandId: TECH, name: 'Tech', shifts: [] },
  { id: 32, companyId: CO, brandId: OTHER, name: 'Other', shifts: [] },
  { id: 33, companyId: CO, brandId: null, name: 'Shared', shifts: [] },
  { id: 34, companyId: 2, brandId: null, name: 'Another company', shifts: [] },
];
const link = (id) => rosters.filter((r) => r.id === id);
const holidays = [
  { id: 1, companyId: CO, brandId: TECH, date: '2026-12-25', endDate: '2026-12-25', name: 'Tech day', rosterGroups: link(31) },
  { id: 2, companyId: CO, brandId: TECH, date: '2026-12-26', endDate: '2026-12-26', name: 'Tech day on shared', rosterGroups: link(33) },
  { id: 3, companyId: CO, brandId: null, date: '2026-12-27', endDate: '2026-12-27', name: 'Company day', rosterGroups: link(31) },
];

function setup() {
  const t = reset();
  t.Company.insert({ id: CO, name: 'Parent', usesBrands: true });
  db.Brand.findOne = async ({ where }) => [TECH, OTHER].map((id) => ({ id, companyId: CO })).find((b) => matches(b, where)) || null;
  db.RosterGroup.findOne = async ({ where }) => rosters.find((r) => matches(r, where)) || null;
  db.Department.findOne = async ({ where }) => [{ id: 22, companyId: CO, brandId: TECH }].find((d) => matches(d, where)) || null;
  db.Holiday.findAll = async ({ where }) => holidays.filter((h) => matches(h, where));
  return t;
}
const wrongBrand = (err) => /different Brand/.test(err.message);

test('rosterAllowedForBrand', () => {
  assert.equal(rosterAllowedForBrand(TECH, null), true);
  assert.equal(rosterAllowedForBrand(TECH, String(TECH)), true);
  assert.equal(rosterAllowedForBrand(TECH, OTHER), false);
  assert.equal(rosterAllowedForBrand(null, OTHER), true);
});

test('adding an employee', async (t) => {
  const create = (brandId, rosterGroupId, extra = {}) => {
    setup();
    return employees.createEmployee({ companyId: CO, name: 'X', brandId, rosterGroupId, ...extra });
  };
  await t.test('No Brand + Tech roster → allowed', async () => assert.equal((await create(null, 31)).rosterGroupId, 31));
  await t.test('Tech + Tech roster → allowed', async () => assert.equal((await create(TECH, 31)).rosterGroupId, 31));
  await t.test('other brand + Tech roster → still refused', () => assert.rejects(create(OTHER, 31), wrongBrand));
  await t.test("No Brand + another company's roster → refused", () => assert.rejects(create(null, 34), /not found for this company/));
  await t.test("No Brand + Tech's department → still refused", () => assert.rejects(create(null, 31, { departmentId: 22 }), wrongBrand));
});

test('changing the roster', async (t) => {
  const change = async (brandId) => {
    const tables = setup();
    db.RosterTransferLog.create = async () => ({ id: 1 });
    tables.Employee.insert({ id: 5, companyId: CO, brandId, rosterGroupId: null });
    await changeEmployeeRoster({ companyId: CO, employeeId: 5, id: 5, newRosterGroupId: 31, carryForward: false, actorUserId: 1 });
    return tables.Employee.rows[0].rosterGroupId;
  };
  await t.test('No Brand → Tech roster works', async () => assert.equal(await change(null), 31));
  await t.test('other brand → refused', () => assert.rejects(change(OTHER), wrongBrand));
});

test('holidays follow the roster', async (t) => {
  setup();
  const on = (brandId, rosterGroupId, dateStr) => isHoliday({ companyId: CO, brandId, rosterGroupId, dateStr });
  await t.test("No Brand on Tech's roster gets Tech's and company holidays", async () => {
    assert.equal(await on(null, 31, '2026-12-25'), true);
    assert.equal(await on(null, 31, '2026-12-27'), true);
  });
  await t.test('Tech employee unchanged', async () => assert.equal(await on(TECH, 31, '2026-12-25'), true));
  await t.test('no roster → none', async () => assert.equal(await on(null, null, '2026-12-25'), false));
  await t.test("on the shared roster, Tech's own holiday stays Tech's only (unchanged)", async () => {
    assert.equal(await on(null, 33, '2026-12-26'), false);
    assert.equal(await on(OTHER, 33, '2026-12-26'), false);
    assert.equal(await on(TECH, 33, '2026-12-26'), true);
  });
  await t.test('string / number ids both match', () => {
    assert.equal(holidayAppliesTo({ brandId: '11', rosterGroups: [{ id: '31', brandId: '11' }] }, { brandId: null, rosterGroupId: 31 }), true);
  });
});

test('holiday reminder reaches No Brand employees on the brand roster', async () => {
  setup();
  const staff = [
    { id: 1, userId: 101, brandId: null, rosterGroupId: 31 },
    { id: 2, userId: 102, brandId: TECH, rosterGroupId: 31 },
    { id: 3, userId: 103, brandId: OTHER, rosterGroupId: 31 },
  ];
  db.Employee.findAll = async () => staff;
  db.Holiday.findAll = async () => [{ ...holidays[0], update: async () => {} }];
  const sent = [];
  db.Notification.create = async (row) => { sent.push(row.userId); return { toJSON: () => row }; };
  await sendHolidayReminders({ asOf: new Date('2026-12-24T06:00:00Z') });
  assert.deepEqual(sent.sort(), [101, 102]);
});

test('attendance history and board show the holiday, not absent', async (t) => {
  const attendance = require('../src/modules/attendance/attendance.service');
  const statusFor = async (brandId, view) => {
    setup();
    const emp = { id: 5, companyId: CO, brandId, rosterGroupId: 31, employeeCode: 'E5', name: 'X', dateOfJoining: '2026-01-01', status: 'active', isActive: true };
    db.Employee.findOne = async () => emp;
    db.Employee.findAll = async () => [emp];
    for (const m of ['Attendance', 'LeaveRequest', 'ShiftRoster', 'EmployeeShift', 'RosterGroupShift', 'LeaveType', 'EmployeePayroll', 'LeaveSandwichDay', 'Resignation', 'OdRequest']) {
      if (db[m]) Object.assign(db[m], { findAll: async () => [], findOne: async () => null });
    }
    if (view === 'history') {
      const { rows } = await attendance.listMyAttendanceHistory({ companyId: CO, employeeId: 5, from: '2026-12-25', to: '2026-12-25' });
      return rows[0].status;
    }
    const board = await attendance.listAttendanceBoard({ companyId: CO, year: 2026, month: 12 });
    return board.rows[0].days.find((d) => d.day === 25).code;
  };
  await t.test('history', async () => {
    assert.equal(await statusFor(null, 'history'), 'holiday');
    assert.equal(await statusFor(TECH, 'history'), 'holiday');
    assert.notEqual(await statusFor(OTHER, 'history'), 'holiday');
  });
  await t.test('board', async () => {
    assert.equal(await statusFor(null, 'board'), 'H');
    assert.equal(await statusFor(TECH, 'board'), 'H');
    assert.notEqual(await statusFor(OTHER, 'board'), 'H');
  });
});
