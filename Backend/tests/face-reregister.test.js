'use strict';

// Face ID registration when the same face is already on another ID.
// Offline: DB is fakeDb's dead address, AWS / GCS calls are stubbed.

require('./fakeDb');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/models');
const rekognition = require('../src/utils/rekognition');
const gcs = require('../src/utils/gcs');

let matches;
let profiles;
let deleted;
let deleteOk;
let indexed;
let created;

// Stub before the service destructures them.
rekognition.searchFaceAcrossCompanies = async () => matches;
rekognition.deleteFace = async ({ companyId, faceId }) => {
  if (deleteOk) deleted.push(`${companyId}:${faceId}`);
  return deleteOk;
};
rekognition.indexFace = async () => {
  indexed += 1;
  return { faceId: 'new-face' };
};
gcs.uploadBuffer = async () => {};
gcs.getSignedDownloadUrl = async () => 'url';

const { registerFaceProfile } = require('../src/modules/attendance/faceProfile.service');

db.Company.findByPk = async (id) => ({ id, groupId: 1 });
db.Company.findAll = async () => [{ id: 10 }, { id: 20 }];
db.EmployeeFaceProfile.findOne = async ({ where }) =>
  profiles.find((p) =>
    where.rekognitionFaceId
      ? p.rekognitionFaceId === where.rekognitionFaceId && p.companyId === where.companyId && p.status === where.status
      : p.employeeId === where.employeeId
  ) || null;
db.EmployeeFaceProfile.create = async (fields) => {
  created.push(fields);
  return fields;
};

function profile({ companyId, employeeId, faceId, isActive }) {
  return {
    companyId,
    employeeId,
    rekognitionFaceId: faceId,
    status: 'active',
    employee: { id: employeeId, isActive, loginUser: { email: `e${employeeId}@x.test` } },
    async update(patch) {
      Object.assign(this, patch);
    },
  };
}
const match = (companyId, faceId, Similarity = 99) => ({ companyId, Similarity, Face: { FaceId: faceId } });
const register = () => registerFaceProfile({ companyId: 20, employeeId: 2, imageBuffer: Buffer.from('x') });

beforeEach(() => {
  matches = [];
  profiles = [];
  deleted = [];
  deleteOk = true;
  indexed = 0;
  created = [];
});

test('old ID deactivated: face moves to the new ID', async () => {
  profiles = [profile({ companyId: 10, employeeId: 1, faceId: 'old', isActive: false })];
  matches = [match(10, 'old')];
  const result = await register();
  assert.equal(result.registered, true);
  assert.deepEqual(deleted, ['10:old']);
  assert.equal(profiles[0].status, 'revoked');
  assert.equal(created[0].employeeId, 2);
});

test('old ID still active: blocked, nothing touched', async () => {
  profiles = [profile({ companyId: 10, employeeId: 1, faceId: 'old', isActive: true })];
  matches = [match(10, 'old')];
  await assert.rejects(register(), (e) => e.status === 409 && e.code === 'FACE_ALREADY_REGISTERED');
  assert.deepEqual(deleted, []);
  assert.equal(profiles[0].status, 'active');
  assert.equal(indexed, 0);
});

test('one deactivated and one active match: blocked, deactivated one is not released', async () => {
  profiles = [
    profile({ companyId: 10, employeeId: 1, faceId: 'old', isActive: false }),
    profile({ companyId: 10, employeeId: 3, faceId: 'other', isActive: true }),
  ];
  matches = [match(10, 'old', 99), match(10, 'other', 97)];
  await assert.rejects(register(), (e) => e.status === 409);
  assert.deepEqual(deleted, []);
  assert.equal(profiles[0].status, 'active');
});

test('old face could not be removed from AWS: stops, can be retried', async () => {
  profiles = [profile({ companyId: 10, employeeId: 1, faceId: 'old', isActive: false })];
  matches = [match(10, 'old')];
  deleteOk = false;
  await assert.rejects(register(), (e) => e.status === 503);
  assert.equal(profiles[0].status, 'active');
  assert.equal(indexed, 0);
  deleteOk = true;
  assert.equal((await register()).registered, true);
});

test('a different, deactivated person below the match threshold is left alone', async () => {
  profiles = [profile({ companyId: 10, employeeId: 1, faceId: 'old', isActive: false })];
  matches = [match(10, 'old', 85)];
  await register();
  assert.deepEqual(deleted, []);
  assert.equal(profiles[0].status, 'active');
});
