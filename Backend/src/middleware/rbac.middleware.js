'use strict';

const { Op } = require('sequelize');
const { UserRole, Role, Permission } = require('../models');
const { runWithTenant, getTenantStore } = require('../config/tenant-context');
const { CUSTOM_POWER_ROLE_PREFIX } = require('../utils/customPowerSync');

// Checks user_roles -> role -> permissions for `code`, scoped to the caller's
// own company_id and, when brandId is given, either brand-wide (brand_id
// NULL) or matching-brand grants. Exported standalone so routes needing
// "full access OR own-record access" (e.g. employee:read vs
// employee:read_own) can compose it themselves instead of only getting a
// single-code allow/deny middleware.
// Which UserRole rows count for a caller. Normally: their rows for their
// own company. While acting in a sibling company via a group-level power
// (auth.middleware.js sets homeCompanyId), ONLY their group-level grants
// count (rows on their home company with group_id set) — their ordinary
// roles never reach into another company.
//
// A Group-level power can be limited to chosen companies
// (user_roles.allowed_company_ids, see utils/customPowerSync.js): such a
// grant only counts in a company on its list — the caller's home company
// included. Every other grant has the column NULL and is unaffected.
function companyLimitClause(companyId) {
  return {
    [Op.or]: [{ allowedCompanyIds: null }, { allowedCompanyIds: { [Op.contains]: [Number(companyId)] } }],
  };
}

function grantWhere({ userId, companyId, homeCompanyId }) {
  if (homeCompanyId) {
    return { userId, companyId: homeCompanyId, groupId: { [Op.ne]: null }, [Op.and]: [companyLimitClause(companyId)] };
  }
  if (!companyId) return { userId, companyId };
  return { userId, companyId, [Op.and]: [companyLimitClause(companyId)] };
}

// UserRole is tenant-scoped (models/hooks/tenant-scope.js). While acting,
// the tenant is the TARGET company, which would force company_id back to it
// and hide the caller's home-company grants — so those lookups run with the
// hook switched off (grantWhere already pins company_id explicitly).
function queryGrants(auth, fn) {
  if (!auth.homeCompanyId) return fn();
  return runWithTenant({ ...(getTenantStore() || {}), companyId: null }, fn);
}

async function userHasPermission(auth, code, brandId = null) {
  const where = grantWhere(auth);
  if (brandId) {
    where[Op.or] = [{ brandId: null }, { brandId }];
  }

  const grant = await queryGrants(auth, () => UserRole.findOne({
    where,
    include: [
      {
        model: Role,
        as: 'role',
        required: true,
        include: [
          {
            model: Permission,
            as: 'permissions',
            where: { code },
            required: true,
          },
        ],
      },
    ],
  }));

  return !!grant;
}

// Like userHasPermission, but only counts grants from a REAL role — never a
// per-employee power Role ("Custom Powers – …", utils/customPowerSync.js).
// For rules that hold a power holder back from what an admin with the same
// code may do (assigning powers, deciding a request of an employee with no
// manager). Always runs with the tenant hook off: grantWhere pins company_id
// itself, and while acting the grants live on the home company.
async function holdsOutsidePowers(auth, code, brandId = null) {
  const where = grantWhere(auth);
  if (brandId) where[Op.or] = [{ brandId: null }, { brandId }];
  const grant = await runWithTenant({ ...(getTenantStore() || {}), companyId: null }, () =>
    UserRole.findOne({
      where,
      include: [
        {
          model: Role,
          as: 'role',
          required: true,
          where: { name: { [Op.notLike]: `${CUSTOM_POWER_ROLE_PREFIX}%` } },
          include: [{ model: Permission, as: 'permissions', where: { code }, required: true }],
        },
      ],
    })
  );
  return !!grant;
}

// Resolves *every* brand the caller actually holds `code` for within their
// own company, instead of trusting whatever brandId the client happens to
// send. `companyWide: true` means at least one qualifying grant has
// brand_id NULL (unrestricted within the company); otherwise `brandIds`
// lists the specific brands the caller was actually assigned. This is the
// fix for a recurring gap: brandId was only ever read from
// params/body/query (never derived from the caller's own UserRole rows), so
// a brand-scoped caller who simply omitted brandId from the request bypassed
// brand scoping entirely and got company-wide access for that one call —
// hit in shift_roster update, inviteEmployeeUser, and the
// leave_request/od_request/attendance_regularization/comp_off list routes.
async function getBrandScope(auth, code) {
  const grants = await queryGrants(auth, () => UserRole.findAll({
    where: grantWhere(auth),
    include: [
      {
        model: Role,
        as: 'role',
        required: true,
        include: [
          {
            model: Permission,
            as: 'permissions',
            where: { code },
            required: true,
          },
        ],
      },
    ],
  }));

  if (grants.length === 0) return { allowed: false, companyWide: false, brandIds: [] };

  let companyWide = false;
  const brandIds = new Set();
  for (const grant of grants) {
    if (grant.brandId === null) companyWide = true;
    else brandIds.add(grant.brandId);
  }
  return { allowed: true, companyWide, brandIds: [...brandIds] };
}

// Attaches req.auth.scopedBrandIds so downstream controllers/services can
// enforce brand scope against the *actual* target resource — null means the
// caller holds a company-wide grant (no restriction); an array means the
// caller only holds brand-specific grants and every read/write must be
// confined to those brands regardless of what the request body/query says.
function requirePermission(code) {
  return async function (req, res, next) {
    if (!req.auth) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const scope = await getBrandScope(req.auth, code);
      if (!scope.allowed) {
        return res.status(403).json({ error: 'Forbidden', permission: code });
      }

      if (scope.companyWide) {
        req.auth.scopedBrandIds = null;
      } else {
        req.auth.scopedBrandIds = scope.brandIds;
        const requestedBrandId = req.params.brandId || req.body?.brandId || req.query.brandId || null;
        if (
          requestedBrandId &&
          !scope.brandIds.some((brandId) => String(brandId) === String(requestedBrandId))
        ) {
          return res.status(403).json({ error: 'Forbidden', permission: code });
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { requirePermission, userHasPermission, holdsOutsidePowers, getBrandScope, grantWhere, companyLimitClause };
