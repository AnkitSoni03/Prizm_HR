import type { Brand } from '../api/tenancy';
import type { RosterPolicyGroup } from '../api/companyAdmin/rosterGroups';

// Rosters offered to a company-level ("No Brand") employee: every Roster of
// the company - shared ones and any Brand's. The Brand's name is added so
// Rosters of different Brands can be told apart. Mirrors
// Backend/src/utils/rosterBrand.js.
export function rostersForCompanyLevel(rosterGroups: RosterPolicyGroup[], brands: Brand[]): RosterPolicyGroup[] {
  return rosterGroups.map((rg) => {
    const brandName = rg.brandId ? brands.find((b) => b.id === rg.brandId)?.name : undefined;
    return brandName ? { ...rg, name: `${rg.name} (${brandName})` } : rg;
  });
}
