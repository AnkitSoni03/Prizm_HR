'use strict';

const db = require('../../models');
const { HttpError } = require('../../utils/errors');
const { runAsCompany } = require('../../config/tenant-context');
const { CUSTOM_POWER_ROLE_PREFIX } = require('../../utils/customPowerSync');

const MAX_REASON_LENGTH = 500;

function cleanReason(reason) {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string') throw new HttpError(400, 'reason must be text');
  const text = reason.trim();
  if (text.length > MAX_REASON_LENGTH) {
    throw new HttpError(400, `reason can be at most ${MAX_REASON_LENGTH} characters`);
  }
  return text || null;
}

// Name / email / role of the person editing, as they are right now. The tenant
// hook is off: a Group-level power holder's own records are in another company.
async function describeActor(userId) {
  return runAsCompany(null, async () => {
    const user = await db.User.findByPk(userId, {
      attributes: ['id', 'email'],
      include: [{ model: db.Employee, as: 'employee', attributes: ['id', 'name'] }],
    });
    const grants = await db.UserRole.findAll({
      where: { userId },
      include: [{ model: db.Role, as: 'role', attributes: ['id', 'name'] }],
    });
    const names = [...new Set(grants.map((g) => g.role?.name).filter(Boolean))];
    const real = names.filter((n) => !n.startsWith(CUSTOM_POWER_ROLE_PREFIX));
    const admin = real.filter((n) => n !== 'Employee');
    const hasPower = real.length < names.length;
    const role = admin.length ? admin.join(', ') : hasPower ? 'Employee with power' : real.join(', ');
    return {
      actorUserId: userId,
      actorName: user?.employee?.name || null,
      actorEmail: user?.email || null,
      actorRole: role ? role.slice(0, 255) : null,
    };
  });
}

// The employee must be in the caller's company and, for a brand-scoped
// caller, in one of their brands. 404 otherwise, so ids can't be probed.
async function getScopedEmployee({ companyId, employeeId, scopedBrandIds }) {
  const employee = companyId ? await db.Employee.findOne({ where: { id: employeeId, companyId } }) : null;
  const inBrand =
    !scopedBrandIds || scopedBrandIds.some((id) => employee && String(id) === String(employee.brandId));
  if (!employee || !inBrand) throw new HttpError(404, 'Employee not found');
  return employee;
}

async function listLeaveBalanceLogs({ companyId, employeeId, scopedBrandIds, limit, offset }) {
  await getScopedEmployee({ companyId, employeeId, scopedBrandIds });
  return db.LeaveBalanceLog.findAndCountAll({
    where: { companyId, employeeId },
    order: [['id', 'DESC']],
    limit,
    offset,
  });
}

module.exports = { cleanReason, describeActor, getScopedEmployee, listLeaveBalanceLogs };
