'use strict';

const sameId = (a, b) => String(a) === String(b);

// Whether an employee may be put on a Roster, by Brand. A shared Roster (no
// Brand) is open to everyone; a Brand's Roster is for that Brand's own
// employees and for company-level ("No Brand") employees, who may use any
// Brand's Roster in their company. A Brand's employee can never be on a
// sibling Brand's Roster. The caller checks the company.
function rosterAllowedForBrand(rosterBrandId, employeeBrandId) {
  return !rosterBrandId || !employeeBrandId || sameId(rosterBrandId, employeeBrandId);
}

// Whether a holiday is this employee's: it must be linked to their Roster,
// and be company-wide, their own Brand's, or — for a company-level employee —
// the same Brand's as the Roster they are on. `holiday` needs brandId and
// rosterGroups [{ id, brandId }]. Dates and company are the caller's job.
function holidayAppliesTo(holiday, { brandId, rosterGroupId }) {
  if (!rosterGroupId) return false;
  const link = holiday.rosterGroups.find((rg) => sameId(rg.id, rosterGroupId));
  if (!link) return false;
  if (!holiday.brandId) return true;
  return sameId(holiday.brandId, brandId || link.brandId);
}

module.exports = { rosterAllowedForBrand, holidayAppliesTo };
