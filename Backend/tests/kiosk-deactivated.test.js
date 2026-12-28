'use strict';

// A deactivated ID can't punch at the kiosk; an active one can.
// Offline: DB, AWS and the punch itself are stubbed.

require('./fakeDb');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/models');
const rekognition = require('../src/utils/rekognition');
const officeKiosk = require('../src/modules/attendance/officeKiosk.service');
const kioskLocation = require('../src/modules/attendance/kioskLocation.service');
const attendance = require('../src/modules/attendance/attendance.service');

let faceId;
let punches;
const employees = {
  old: { id: 1, companyId: 10, name: 'A', employeeCode: 'E1', isActive: false },
  new: { id: 2, companyId: 20, name: 'A', employeeCode: 'E2', isActive: true },
};

officeKiosk.resolveKioskScope = async () => ({ groupId: 1, companyIds: [10, 20] });
kioskLocation.requireClaimedLocation = async () => ({ id: 5, name: 'Office' });
rekognition.getLivenessSessionResults = async () => ({
  status: 'SUCCEEDED',
  confidence: 99,
  referenceImage: Buffer.from('x'),
});
rekognition.searchFaceAcrossCompanies = async () => [
  { companyId: employees[faceId].companyId, Similarity: 99, Face: { FaceId: faceId } },
];
attendance.applyAttendancePunch = async (args) => {
  punches.push(args);
  return { action: args.action };
};
db.EmployeeFaceProfile.findOne = async ({ where, include }) => {
  // Only the selected columns come back, as with the real query.
  const all = employees[where.rekognitionFaceId];
  const employee = Object.fromEntries(include[0].attributes.map((k) => [k, all[k]]));
  return { employeeId: all.id, employee };
};
db.EmployeeFaceProfile.update = async () => [1];

const { checkInWithFace } = require('../src/modules/attendance/faceAttendance.service');
const punch = (action) => checkInWithFace({ kioskUserId: 9, kioskSessionId: 's', action, sessionId: 'l' });

beforeEach(() => {
  punches = [];
});

for (const action of ['checkin', 'checkout']) {
  test(`deactivated ID: ${action} refused, nothing recorded`, async () => {
    faceId = 'old';
    await assert.rejects(punch(action), (e) => e.status === 403 && e.code === 'EMPLOYEE_DEACTIVATED');
    assert.equal(punches.length, 0);
  });

  test(`active new ID: ${action} works`, async () => {
    faceId = 'new';
    const result = await punch(action);
    assert.equal(result.employee.id, 2);
    assert.equal(punches.length, 1);
    assert.equal(punches[0].employeeId, 2);
  });
}
