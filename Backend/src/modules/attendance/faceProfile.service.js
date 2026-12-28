'use strict';

const db = require('../../models');
const { HttpError } = require('../../utils/errors');
const { runWithTenant } = require('../../config/tenant-context');
const { uploadBuffer, buildObjectPath, getSignedDownloadUrl } = require('../../utils/gcs');
const { indexFace, deleteFace, searchFaceAcrossCompanies } = require('../../utils/rekognition');
const { notifyUser, notifyApprovers } = require('../../utils/notifications');

const MAX_PHOTO_SIZE_BYTES = 8 * 1024 * 1024; // 8MB — a single still frame, not a video

// Same threshold faceAttendance.service.js uses to accept a kiosk match —
// deliberately not paired with that flow's ambiguity margin, since here the
// question is simply "does this face already belong to someone", not
// "identify exactly who". Reusing the number (rather than a separate,
// looser one) means a face this sure to be treated as a duplicate here is
// also sure enough to actually be matched at check-in — the two checks stay
// consistent with each other.
const DUPLICATE_SIMILARITY_THRESHOLD = 92;

// A kiosk identifies a face across every company in its Group (see
// faceAttendance.service.js), so two different employees under the same
// Group sharing one face would be a real ambiguity at check-in time, not
// just a data-quality nit — duplicate detection at registration has to
// search the same scope a kiosk search would, not just the registering
// employee's own company.
async function companyIdsInSameGroup(companyId) {
  const company = await db.Company.findByPk(companyId, { attributes: ['id', 'groupId'] });
  if (!company || !company.groupId) return [companyId];

  const companies = await db.Company.findAll({ where: { groupId: company.groupId }, attributes: ['id'] });
  return companies.map((c) => c.id);
}

// Rejects (409) if this photo's face already matches a *different*
// employee's active profile anywhere in the Group. Looked up the same way
// faceAttendance.service.js resolves a kiosk match — by the AWS FaceId
// against EmployeeFaceProfile, never trusting Rekognition's ExternalImageId
// alone — so a stray AWS-side face with no corresponding local row is
// treated as "no duplicate" rather than a false positive.
//
// A match on a DEACTIVATED employee doesn't block: the same person may have
// been given a new ID (e.g. moved to another company of the Group). Those
// profiles are returned for the caller to release before registering.
async function assertFaceNotAlreadyRegistered({ companyId, employeeId, imageBuffer }) {
  const companyIds = await companyIdsInSameGroup(companyId);
  const matches = await searchFaceAcrossCompanies({ companyIds, imageBuffer });
  const releasable = [];

  // On a re-registration, this employee's OWN previous face is still in the
  // collection (it isn't deleted until after this check passes) and is
  // usually the closest match by far — so the very top match being "self"
  // must not short-circuit the whole check. Walk every match down to the
  // threshold and resolve each one back to its real owner via the local
  // EmployeeFaceProfile row, the same way faceAttendance.service.js resolves
  // a kiosk match — never trusting Rekognition's own ExternalImageId for
  // identity — until the first one that turns out to be a *different*
  // employee.
  for (const match of matches) {
    if (match.Similarity < DUPLICATE_SIMILARITY_THRESHOLD) break; // sorted descending — nothing further can qualify

    // EmployeeFaceProfile is tenant-scoped (models/hooks/tenant-scope.js),
    // and this runs under the *registering* employee's own company context
    // — a duplicate living in a sibling company of the same Group would
    // otherwise be silently filtered out by that hook forcing company_id
    // back to the caller's own (CLAUDE.md's "Known gotcha" note). Bypassed
    // the same way officeKiosk.service.js::createScannerAccount bypasses it
    // for the Scanner role lookup — this query already carries its own
    // explicit companyId, so the hook has nothing legitimate to add.
    // eslint-disable-next-line no-await-in-loop
    const existing = await runWithTenant({ companyId: null }, () =>
      db.EmployeeFaceProfile.findOne({
        where: { companyId: match.companyId, rekognitionFaceId: match.Face.FaceId, status: 'active' },
        include: [
          {
            model: db.Employee,
            as: 'employee',
            attributes: ['id', 'userId', 'isActive'],
            include: [{ model: db.User, as: 'loginUser', attributes: ['email'], paranoid: false }],
          },
        ],
      })
    );
    if (!existing || !existing.employee) continue; // stray AWS-side face with no local row — not a duplicate
    if (String(existing.employeeId) === String(employeeId)) continue; // this employee's own (pre-replacement) face
    if (existing.employee.isActive === false) {
      releasable.push(existing);
      continue;
    }

    const email = existing.employee.loginUser?.email;
    throw new HttpError(
      409,
      email
        ? `Your face is already registered via "${email}". Each face can only be registered to one account.`
        : 'Your face is already registered to another account.',
      'FACE_ALREADY_REGISTERED'
    );
  }

  return releasable;
}

// Takes the face off a deactivated employee's old ID. The AWS copy must
// really be gone: left behind, it would tie with the new registration and
// the kiosk would reject both as ambiguous — so a failure stops here and the
// employee simply tries again. The old row is kept as 'revoked'; if that ID
// is ever reactivated, it shows as not registered.
async function releaseFaceProfile(profile) {
  const deleted = await deleteFace({ companyId: profile.companyId, faceId: profile.rekognitionFaceId });
  if (!deleted) {
    throw new HttpError(503, 'Could not move your Face ID from your old account. Please try again in a moment.');
  }
  // The old ID can be in a sibling company — same tenant-hook bypass as above.
  await runWithTenant({ companyId: null }, () =>
    profile.update({ status: 'revoked', retakeAllowed: false, retakeRequestedAt: null })
  );
}

async function registerFaceProfile({ companyId, employeeId, imageBuffer }) {
  if (!employeeId) throw new HttpError(400, 'No employee record linked to this user');
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new HttpError(400, 'A photo is required to register your face');
  }
  if (imageBuffer.length > MAX_PHOTO_SIZE_BYTES) {
    throw new HttpError(400, 'Photo is too large');
  }

  // Look up including soft-deleted rows so a previously-revoked profile is
  // restored-and-updated in place, rather than colliding with the partial
  // unique index (one active row per employee) on a fresh insert.
  let profile = await db.EmployeeFaceProfile.findOne({ where: { employeeId }, paranoid: false });

  // A registered face can only be replaced once an admin has allowed a
  // retake (employee popup → Face ID toggle).
  if (isLocked(profile)) {
    throw new HttpError(
      403,
      'Your face is already registered. Request a retake and wait for your admin to allow it.',
      'FACE_RETAKE_NOT_ALLOWED'
    );
  }

  // Checked before touching anything else — indexFace below would otherwise
  // add this photo to the collection unconditionally, so the duplicate
  // check has to run first and reject up front.
  const releasable = await assertFaceNotAlreadyRegistered({ companyId, employeeId, imageBuffer });
  for (const oldProfile of releasable) {
    // eslint-disable-next-line no-await-in-loop
    await releaseFaceProfile(oldProfile);
  }

  // Re-registering — drop the old AWS-side face first so a stale/replaced
  // photo doesn't linger in the collection as a second, orphaned match
  // candidate for the same employee. Best-effort: never blocks re-registration.
  if (profile && profile.rekognitionFaceId) {
    await deleteFace({ companyId, faceId: profile.rekognitionFaceId });
  }

  const { faceId } = await indexFace({ companyId, employeeId, imageBuffer });

  const destination = buildObjectPath({
    companyId,
    resource: 'face-profiles',
    resourceId: employeeId,
    fileName: `photo-${Date.now()}.jpg`,
  });
  await uploadBuffer({ buffer: imageBuffer, destination, contentType: 'image/jpeg' });

  const fields = {
    companyId,
    employeeId,
    rekognitionFaceId: faceId,
    photoObjectPath: destination,
    status: 'active',
    registeredAt: new Date(),
    // One retake per permission — locked again after this registration.
    retakeAllowed: false,
    retakeRequestedAt: null,
  };

  if (profile) {
    if (profile.deletedAt) await profile.restore();
    await profile.update(fields);
  } else {
    profile = await db.EmployeeFaceProfile.create(fields);
  }

  return { registered: true, registeredAt: profile.registeredAt, photoUrl: await signPhotoUrl(profile) };
}

function isLocked(profile) {
  return !!profile && !profile.deletedAt && profile.status === 'active' && !profile.retakeAllowed;
}

// Short-lived signed URL for the employee's own registered photo (bucket is
// private). Best-effort — a GCS hiccup must never hide the registered status.
async function signPhotoUrl(profile) {
  if (!profile.photoObjectPath) return null;
  try {
    return await getSignedDownloadUrl(profile.photoObjectPath);
  } catch (err) {
    console.error('[faceProfile] could not sign photo URL', err.message);
    return null;
  }
}

async function getMyFaceProfileStatus({ employeeId }) {
  if (!employeeId) throw new HttpError(400, 'No employee record linked to this user');

  const profile = await db.EmployeeFaceProfile.findOne({ where: { employeeId, status: 'active' } });
  return toStatus(profile);
}

async function toStatus(profile) {
  return profile
    ? {
        registered: true,
        registeredAt: profile.registeredAt,
        status: profile.status,
        photoUrl: await signPhotoUrl(profile),
        retakeAllowed: profile.retakeAllowed,
        retakeRequestedAt: profile.retakeRequestedAt,
      }
    : {
        registered: false,
        registeredAt: null,
        status: null,
        photoUrl: null,
        retakeAllowed: false,
        retakeRequestedAt: null,
      };
}

// Employee asks an admin to allow replacing their registered face. Notifies
// everyone who can edit this employee (employee:update, company-wide or the
// employee's brand, plus Group-level holders). Asking again while a request
// is pending doesn't re-notify.
async function requestFaceRetake({ companyId, employeeId, userId }) {
  if (!employeeId) throw new HttpError(400, 'No employee record linked to this user');

  const profile = await db.EmployeeFaceProfile.findOne({ where: { employeeId, status: 'active' } });
  if (!profile) throw new HttpError(400, 'You have not registered your face yet — register it directly.');
  if (profile.retakeAllowed || profile.retakeRequestedAt) return toStatus(profile);

  await profile.update({ retakeRequestedAt: new Date() });

  const employee = await db.Employee.findByPk(employeeId, { attributes: ['id', 'name', 'employeeCode', 'brandId'] });
  await notifyApprovers({
    companyId,
    brandId: employee?.brandId || null,
    code: 'employee:update',
    excludeUserId: userId,
    type: 'face_retake_requested',
    title: 'Face ID retake requested',
    body: `${employee?.name || 'An employee'}${employee?.employeeCode ? ` (${employee.employeeCode})` : ''} wants to re-register their Face ID. Open the employee and turn on "Allow Face ID retake".`,
  });

  return toStatus(profile);
}

// Admin toggle (employee popup → Face ID). The caller has already been
// checked against the employee (employee.controller.js). Never touches the
// registered face itself.
async function setFaceRetakeAllowed({ employee, allowed }) {
  const profile = await db.EmployeeFaceProfile.findOne({
    where: { employeeId: employee.id, status: 'active' },
  });
  if (!profile) throw new HttpError(400, 'This employee has not registered their face yet');

  const hadRequest = !!profile.retakeRequestedAt;
  await profile.update({ retakeAllowed: !!allowed, retakeRequestedAt: null });

  if (employee.userId && (allowed || hadRequest)) {
    await notifyUser({
      companyId: employee.companyId,
      userId: employee.userId,
      type: allowed ? 'face_retake_allowed' : 'face_retake_declined',
      title: allowed ? 'Face ID retake allowed' : 'Face ID retake not allowed',
      body: allowed
        ? 'You can now re-register your face from Settings → Face ID.'
        : 'Your admin did not allow a Face ID retake. Your current face stays registered.',
    });
  }

  return toStatus(profile);
}

module.exports = { registerFaceProfile, getMyFaceProfileStatus, requestFaceRetake, setFaceRetakeAllowed };
