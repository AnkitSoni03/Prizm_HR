// Which views the Team Approvals page offers on a tab, from the permissions
// the caller holds IN THE COMPANY THEY ARE VIEWING (the backend enforces the
// same rule either way):
//   - 'company': company/brand-wide `<domain>:read` (e.g. the "Approve
//     Leave / OD / Comp-Off" power). A Group-level power limited to chosen
//     companies only grants this inside those companies.
//   - 'reports': `<domain>:read_reports` (granted to every Employee) — every
//     employee who has the caller as primary OR additional manager, in any
//     company of the Group. Empty for someone who manages nobody.
export type ApprovalScope = 'company' | 'reports';
export type ApprovalDomain = 'leave_request' | 'od_request' | 'comp_off';

export function availableScopes(hasPermission: (code: string) => boolean, domain: ApprovalDomain): ApprovalScope[] {
  const scopes: ApprovalScope[] = [];
  if (hasPermission(`${domain}:read_reports`)) scopes.push('reports');
  if (hasPermission(`${domain}:read`)) scopes.push('company');
  return scopes;
}

// Opens on "All employees" when the caller holds it here: in the home company
// every employee also holds read_reports, and opening on "My team" showed an
// approver with no reports an empty page.
export function defaultScope(scopes: ApprovalScope[]): ApprovalScope | null {
  return scopes.includes('company') ? 'company' : (scopes[0] ?? null);
}
