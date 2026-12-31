import { useEffect, useState, type FormEvent } from 'react';
import axios from 'axios';
import { Calendar, Check, CheckCircle2, Copy, FileText, Pencil, Save, Trash2, X } from 'lucide-react';
import { Modal } from '../../../components/ui/Modal';
import { Input } from '../../../components/ui/Input';
import { Select } from '../../../components/ui/Select';
import { GroupManagerPicker } from '../../../components/ui/GroupManagerPicker';
import { Button } from '../../../components/ui/Button';
import { Badge } from '../../../components/ui/Badge';
import { Tabs } from '../../../components/ui/Tabs';
import { RejectReasonModal } from '../../../components/RejectReasonModal';
import { ChangeRosterModal } from '../../../components/ChangeRosterModal';
import { hasAdminRole } from '../../../routes/roleRedirect';
import { useAuth } from '../../../context/auth-context';
import { useConfirm } from '../../../context/confirm-context';
import { useToast } from '../../../context/toast-context';
import {
  assignEmployeePowers,
  setEmployeeManagers,
  getEmployee,
  updateEmployee,
  transferEmployee,
  inviteEmployeeUser,
  resendEmployeeInvite,
  transferEmployeeLogin,
  setEmployeeActive,
  deleteEmployee,
  uploadEmployeePhoto,
  removeEmployeePhoto,
  type RosterTransferDetail,
} from '../../../api/companyAdmin/employees';
import { PhotoUploadField } from '../../../components/ui/PhotoUploadField';
import { FileUploadField } from '../../../components/ui/FileUploadField';
import { FilePreviewModal } from '../../../components/ui/FilePreviewModal';
import { Avatar } from '../../../components/ui/Avatar';
import { EmployeeFaceIdCard } from '../../../components/EmployeeFaceIdCard';
import {
  listEmployeeDocuments,
  uploadEmployeeDocument,
  updateEmployeeDocument,
  deleteEmployeeDocument,
  verifyEmployeeDocument,
  rejectEmployeeDocument,
  listDocumentRequests,
  createDocumentRequest,
  cancelDocumentRequest,
  type EmployeeDocument,
  type DocumentUploadRequest,
} from '../../../api/companyAdmin/employeeDocuments';
import {
  listPowerBrands,
  listPowers,
  resolvePowerBrands,
  resolvePowerLevels,
  type PowerBrand,
  type PowerBrandMap,
  type PowerLevelMap,
} from '../../../api/powers';
import { LeaveBalanceHistory } from '../../../components/LeaveBalanceHistory';
import { PowerAssignment } from '../../../components/PowerAssignment';
import { listLeaveBalances, bulkAdjustLeaveBalances, type LeaveBalance } from '../../../api/companyAdmin/leaveBalance';
import type { Brand, Department, Designation, Employee } from '../../../api/tenancy';
import type { RosterPolicyGroup } from '../../../api/companyAdmin/rosterGroups';
import { assignCompOffPolicy, listCompOffPolicies, type CompOffPolicy } from '../../../api/companyAdmin/compOffPolicies';
import { INDIAN_STATES } from '../../../utils/indianStates';
import { NO_BRAND_LABEL, NO_BRAND_VALUE, canUseNoBrand, toApiBrandId } from '../../../utils/noBrand';
import { rostersForCompanyLevel } from '../../../utils/rosterOptions';
import { GENDER_OPTIONS } from '../../../utils/gender';
import { holidayAuditName } from '../../../api/companyAdmin/holidays';
import { formatDisplayDate, formatDisplayDateTime, daysUntil } from '../../../utils/dateDisplay';
import { WEEKDAY_LABELS, weeklyOffLabel } from '../../../utils/weekdays';
import { listCompOffCredits, type CompOffCredit } from '../../../api/companyAdmin/approvals';
import { ProbationPeriodField } from '../../../components/ProbationPeriodField';
import { RosterQueueFields } from '../../../components/RosterQueueFields';
import { probationEndDate, type ProbationPeriodUnit } from '../../../utils/probation';
import { addDaysToDate, balancePeriodLabel } from '../../../utils/yearlyCycle';

interface EmployeeDetailModalProps {
  employee: Employee;
  brands: Brand[];
  departments: Department[];
  designations: Designation[];
  // Optional — omitted entirely by call sites that don't manage Roster
  // Groups (e.g. Super Admin's BrandCard, ESS's document-verification view).
  rosterGroups?: RosterPolicyGroup[];
  onClose: () => void;
  onUpdated: () => void;
  // Separate from onUpdated (which also closes this modal, e.g. after
  // saving Details/Transfer) — a photo change should refresh the parent's
  // list (so its avatar picks up the new photo) without closing this modal.
  onPhotoChanged?: () => void;
  // Which tab to open on. Defaults to 'details'; the ESS Document
  // Verification page (a power-holder with no employee:update) opens
  // straight to 'documents' since that's the only tab it cares about.
  initialTab?: 'details' | 'documents' | 'powers' | 'leaves';
}

// Same mapping as ess/MyCompOffPage.tsx's STATUS_TONE.
const COMP_OFF_STATUS_TONE: Record<CompOffCredit['status'], 'success' | 'warning' | 'danger' | 'neutral'> = {
  pending_approval: 'warning',
  approved: 'success',
  rejected: 'danger',
  expired: 'neutral',
  used: 'neutral',
  revoked: 'danger',
};

const EMPLOYMENT_TYPES = [
  { value: 'full_time', label: 'Full-time' },
  { value: 'part_time', label: 'Part-time' },
  { value: 'contract', label: 'Contract' },
  { value: 'probation', label: 'Probation' },
  { value: 'intern', label: 'Intern' },
];

const STATUS_OPTIONS = [
  { value: 'onboarding', label: 'Onboarding' },
  { value: 'active', label: 'Active' },
  { value: 'on_notice', label: 'On Notice' },
  { value: 'exited', label: 'Exited' },
  { value: 'archived', label: 'Archived' },
];

// Today as YYYY-MM-DD in the browser's own timezone.
function todayLocal() {
  return new Date().toLocaleDateString('en-CA');
}

function statusTone(status: Employee['status']) {
  if (status === 'active') return 'success';
  if (status === 'onboarding' || status === 'on_notice') return 'warning';
  return 'neutral';
}

function docStatusTone(status: EmployeeDocument['status']) {
  if (status === 'verified') return 'success' as const;
  if (status === 'rejected') return 'danger' as const;
  return 'warning' as const;
}

function extractError(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err) && typeof err.response?.data?.error === 'string') {
    return err.response.data.error;
  }
  return fallback;
}

export function EmployeeDetailModal({
  employee,
  brands,
  departments,
  designations,
  rosterGroups = [],
  onClose,
  onUpdated,
  onPhotoChanged,
  initialTab = 'details',
}: EmployeeDetailModalProps) {
  const { user, hasPermission } = useAuth();
  const confirm = useConfirm();
  const showToast = useToast();
  const usesBrands = user?.companyUsesBrands ?? true;
  // A company-level employee of a Brand-mode company shows as "No Brand".
  const currentBrandValue = employee.brandId ?? (usesBrands ? NO_BRAND_VALUE : '');
  const allowNoBrand = usesBrands && (canUseNoBrand(user) || currentBrandValue === NO_BRAND_VALUE);
  // Departments valid for a Brand choice ("No Brand" = shared ones only).
  const brandMatches = (recordBrandId: string | null, value: string) =>
    value === NO_BRAND_VALUE ? !recordBrandId : recordBrandId === value;
  const canUpdate = hasPermission('employee:update');
  // Group Admin / Super Admin assign powers without holding employee:update
  // themselves — they're the only ones who can grant Group level (see
  // Backend/src/modules/org/employee.routes.js's requirePowerAssignAccess).
  // employee:update held only through a per-employee power ("Manage
  // Employees") doesn't let the holder assign powers — the backend rejects
  // it (employee.routes.js::requirePowerAssignAccess), so hide the tab.
  const canManagePowers =
    (canUpdate && hasAdminRole(user?.roles)) ||
    !!user?.roles.some((role) => role.name === 'Group Admin' || role.name === 'Super Admin');
  const canTransfer = hasPermission('employee:transfer');
  const canDelete = hasPermission('employee:delete');
  const canReadDocs = hasPermission('employee_document:read');
  const canUploadDocs = hasPermission('employee_document:upload');
  const canVerifyDocs = hasPermission('employee_document:verify');
  const canInviteEss = hasPermission('user:invite');
  const canReadLeaveBalances = hasPermission('leave_balance:read');
  const canAdjustLeaveBalances = hasPermission('leave_balance:adjust');

  // Designation/Roster Group are edited here WITHOUT touching
  // this employee's own Brand (that's the separate Transfer form below), so
  // each narrows down to ONLY the employee's OWN Brand's records — never a
  // sibling Brand's, and not the company's Shared ones either, matching the
  // same "a specific Brand means only that Brand's own" rule already applied
  // to the Add Employee form. A direct-mode company (usesBrands false) has
  // no Brand dimension at all, so nothing is filtered there.
  const availableDesignations = usesBrands
    ? designations.filter((d) => d.brandId === employee.brandId)
    : designations;
  // Exception: a "No Brand" employee may use any Brand's Roster.
  const companyLevelRosterGroups = usesBrands && !employee.brandId ? rostersForCompanyLevel(rosterGroups, brands) : null;
  const availableRosterGroups =
    companyLevelRosterGroups ?? (usesBrands ? rosterGroups.filter((rg) => rg.brandId === employee.brandId) : rosterGroups);

  const [activeTab, setActiveTab] = useState<'details' | 'documents' | 'powers' | 'leaves'>(initialTab);
  // Face ID card: every admin except Super Admin.
  const isSuperAdminViewer = !!user?.roles.some((role) => role.name === 'Super Admin');

  const [photoDownloadUrl, setPhotoDownloadUrl] = useState(employee.photoDownloadUrl ?? null);
  const [isSavingPhoto, setIsSavingPhoto] = useState(false);

  // Optional — Super Admin's minimal "name only" creation leaves this
  // unset; this is where Company Admin/Brand Admin assign or correct it.
  const [employeeCode, setEmployeeCode] = useState(employee.employeeCode ?? '');
  const [designationId, setDesignationId] = useState(employee.designationId ?? '');
  // One or more — the first is saved as the primary managerId (unchanged
  // single field underneath), any rest via setEmployeeManagers right after.
  // A leave request from this employee needs ALL of them to approve before
  // it finalizes (see leaveRequest.service.js). Starts with just the
  // primary manager (all `employee` prop has, from the list view); the
  // effect below fills in any additional ones once the full record loads.
  const [managerIds, setManagerIds] = useState<string[]>(employee.managerId ? [employee.managerId] : []);
  // Assigned HR (one) — name only; decides this employee's resignation.
  const [hrIds, setHrIds] = useState<string[]>(employee.hrEmployeeId ? [employee.hrEmployeeId] : []);
  const [dateOfJoining, setDateOfJoining] = useState(employee.dateOfJoining ?? '');
  const [dateOfBirth, setDateOfBirth] = useState(employee.dateOfBirth ?? '');
  const [gender, setGender] = useState<'male' | 'female' | 'other' | ''>(employee.gender ?? '');
  const [employmentType, setEmploymentType] = useState(employee.employmentType);
  const [probationPeriodDays, setProbationPeriodDays] = useState(
    employee.probationPeriodDays ? String(employee.probationPeriodDays) : ''
  );
  const [probationPeriodUnit, setProbationPeriodUnit] = useState<ProbationPeriodUnit>(employee.probationPeriodUnit ?? 'days');
  const [nextRosterGroupId, setNextRosterGroupId] = useState(employee.nextRosterGroupId ?? '');
  const [yearlyCycleStartMonth, setYearlyCycleStartMonth] = useState(
    employee.yearlyCycleStartMonth ? String(employee.yearlyCycleStartMonth) : ''
  );
  const [status, setStatus] = useState(employee.status);
  // Asked when the employee leaves (status exited / archived, or switched
  // off) — salary is paid up to this day.
  const [lastWorkingDate, setLastWorkingDate] = useState(employee.lastWorkingDate ?? todayLocal());
  const isExitStatus = status === 'exited' || status === 'archived';
  const [workState, setWorkState] = useState(employee.workState ?? '');
  const [weekOffLeaveBlockedDays, setWeekOffLeaveBlockedDays] = useState<number[]>(
    employee.weekOffLeaveBlockedDays ?? []
  );
  // Only present once the full record (fetched below) loads — the list
  // view's `employee` prop doesn't eager-load defaultShift/todayRoster, so
  // there's nothing to gate the "Can't Take Leave On" field on until then.
  const [resolvedShift, setResolvedShift] = useState<Employee['defaultShift']>(null);
  const [isSavingDetails, setIsSavingDetails] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  useEffect(() => {
    if (!canUpdate) return;
    getEmployee(employee.id)
      .then((full) => {
        const additional = (full.additionalManagerLinks ?? []).map((link) => link.manager.id);
        const primary = full.managerId ? [full.managerId] : [];
        setManagerIds([...new Set([...primary, ...additional])]);
        setHrIds(full.hrEmployeeId ? [full.hrEmployeeId] : []);
        setWeekOffLeaveBlockedDays(full.weekOffLeaveBlockedDays ?? []);
        setResolvedShift(full.defaultShift ?? full.todayRoster?.shift ?? null);
      })
      .catch(() => {
        /* non-critical — the picker just keeps its initial primary-only value */
      });
  }, [canUpdate, employee.id]);

  // Only meaningful for a 0-weekly-off + Week-Off-Leave-enabled Shift.
  const showWeekOffBlockField =
    canUpdate && !!resolvedShift && resolvedShift.weeklyOffDays.length === 0 && resolvedShift.weekOffLeaveEnabled === true;

  function toggleBlockedDay(day: number) {
    setWeekOffLeaveBlockedDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)));
  }

  const [transferBrandId, setTransferBrandId] = useState(currentBrandValue);
  const [transferDepartmentId, setTransferDepartmentId] = useState(employee.departmentId ?? '');
  const [isTransferring, setIsTransferring] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);

  const [essEmail, setEssEmail] = useState('');
  const [isInvitingEss, setIsInvitingEss] = useState(false);
  const [essInviteError, setEssInviteError] = useState<string | null>(null);
  const [essInviteSent, setEssInviteSent] = useState(false);
  const [essActivationToken, setEssActivationToken] = useState<string | null>(null);
  const [isEssLinkCopied, setIsEssLinkCopied] = useState(false);

  const essActivationUrl = essActivationToken
    ? `${window.location.origin}/activate?token=${encodeURIComponent(essActivationToken)}`
    : null;

  // employee.loginUser is only eager-loaded by GET /employees/:id — the
  // `employee` prop comes from the list view, which doesn't include it, so
  // it's fetched here once when this employee actually has a linked login.
  const [linkedUser, setLinkedUser] = useState<Employee['loginUser']>(undefined);
  const [isAccountActive, setIsAccountActive] = useState(employee.isActive);
  const [isTogglingAccount, setIsTogglingAccount] = useState(false);

  const [isTransferFormOpen, setIsTransferFormOpen] = useState(false);
  const [transferLoginEmail, setTransferLoginEmail] = useState('');
  const [isTransferringLogin, setIsTransferringLogin] = useState(false);
  const [transferLoginError, setTransferLoginError] = useState<string | null>(null);
  const [transferInviteSent, setTransferInviteSent] = useState(false);
  const [transferActivationToken, setTransferActivationToken] = useState<string | null>(null);
  const [isTransferLinkCopied, setIsTransferLinkCopied] = useState(false);

  const [isResendingInvite, setIsResendingInvite] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendActivationToken, setResendActivationToken] = useState<string | null>(null);
  const resendActivationUrl = resendActivationToken
    ? `${window.location.origin}/activate?token=${encodeURIComponent(resendActivationToken)}`
    : null;

  const transferActivationUrl = transferActivationToken
    ? `${window.location.origin}/activate?token=${encodeURIComponent(transferActivationToken)}`
    : null;

  useEffect(() => {
    if (!canInviteEss || !employee.userId) return;
    let cancelled = false;
    getEmployee(employee.id)
      .then((full) => {
        if (!cancelled) setLinkedUser(full.loginUser ?? null);
      })
      .catch(() => {
        if (!cancelled) setLinkedUser(null);
      });
    return () => {
      cancelled = true;
    };
  }, [canInviteEss, employee.id, employee.userId]);

  // defaultShift/todayRoster/compOffPolicy (resolved server-side "as of
  // today") aren't on the list-view `employee` prop — same reason
  // customRole/loginUser above need their own fetch of the full
  // GET /employees/:id record.
  const [shiftSummary, setShiftSummary] = useState<
    Pick<Employee, 'defaultShift' | 'todayRoster' | 'compOffPolicy'> | undefined
  >(undefined);

  function refreshShiftSummary() {
    getEmployee(employee.id)
      .then((full) =>
        setShiftSummary({
          defaultShift: full.defaultShift ?? null,
          todayRoster: full.todayRoster ?? null,
          compOffPolicy: full.compOffPolicy ?? null,
        })
      )
      .catch(() => setShiftSummary({ defaultShift: null, todayRoster: null, compOffPolicy: null }));
  }

  useEffect(() => {
    refreshShiftSummary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employee.id]);

  // Assigning a Roster is now the one thing that drives an employee's shift
  // (via the Roster's own linked Shift — see shift.service.js/
  // attendance.service.js::resolveShiftForDate) — manual per-employee
  // default-shift assignment (employee_shifts) no longer has any UI, here or
  // on the Shifts page's "Assign Default Shift" button (removed). Changing
  // it goes through ChangeRosterModal (not a plain field edit) since a
  // Roster switch can leave real leave balance behind — see
  // rosterTransfer.service.js.
  const [isChangeRosterModalOpen, setIsChangeRosterModalOpen] = useState(false);
  // Rosters never expire — the only scheduled change is the queued Roster a
  // Probation/Intern employee moves to the day after their period ends.
  const isInPeriod = employee.employmentType === 'probation' || employee.employmentType === 'intern';
  const queuedRoster = isInPeriod && employee.nextRosterGroupId
    ? rosterGroups.find((rg) => rg.id === employee.nextRosterGroupId) ?? null
    : null;
  const savedPeriodEnd = employee.dateOfJoining
    ? probationEndDate(employee.dateOfJoining, employee.probationPeriodDays ?? null, employee.probationPeriodUnit ?? 'days')
    : null;
  // Rosters this employee may be put on: Shared ones and their own Brand's.
  const assignableRosterGroups = companyLevelRosterGroups ?? rosterGroups.filter((rg) => !rg.brandId || rg.brandId === employee.brandId);

  function handleRosterChanged(details: RosterTransferDetail[]) {
    setIsChangeRosterModalOpen(false);
    if (details.length > 0) {
      const movedCount = details.filter((d) => d.action === 'moved_to_carry_forward').length;
      const resetCount = details.filter((d) => d.action === 'reset' || d.action === 'not_carry_forward_type' || d.action === 'capped_to_zero').length;
      const parts: string[] = [];
      if (movedCount > 0) parts.push(`${movedCount} moved to Carry Forward`);
      if (resetCount > 0) parts.push(`${resetCount} reset`);
      showToast(parts.length > 0 ? `Roster changed — ${parts.join(', ')}.` : 'Roster changed.', 'success');
    } else {
      showToast('Roster changed.', 'success');
    }
    onUpdated();
  }

  // Comp-off is opt-in (see Comp Off Setting) — this is the same
  // single-employee assign action as that page's bulk Assign Employees tab,
  // just inline here for the common "I'm already looking at this one
  // employee" case. canAssignCompOff also gates the policy-list fetch below
  // so a caller without the permission never makes the call.
  const canAssignCompOff = hasPermission('comp_off_policy:assign');
  const [compOffPolicies, setCompOffPolicies] = useState<CompOffPolicy[]>([]);
  // Same "only this employee's own Brand" narrowing as Designation/Manager/
  // Roster Group above — a Comp-Off Policy tagged to a sibling Brand (or the
  // company's Shared ones) has no business being offered here.
  const availableCompOffPolicies = usesBrands
    ? compOffPolicies.filter((p) => p.brandId === employee.brandId)
    : compOffPolicies;
  const [assignCompOffPolicyId, setAssignCompOffPolicyId] = useState('');
  const [isAssigningCompOff, setIsAssigningCompOff] = useState(false);
  const [assignCompOffError, setAssignCompOffError] = useState<string | null>(null);

  useEffect(() => {
    if (!canAssignCompOff) return;
    listCompOffPolicies()
      .then(setCompOffPolicies)
      .catch(() => setCompOffPolicies([]));
  }, [canAssignCompOff]);

  // shiftSummary (and the compOffPolicy it carries) resolves asynchronously
  // after mount — sync the picker's initial value once it lands, rather than
  // trying to read it from the list-view `employee` prop, which doesn't
  // have it (same reason shiftSummary itself needs its own fetch above).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAssignCompOffPolicyId(shiftSummary?.compOffPolicy?.id ?? '');
  }, [shiftSummary?.compOffPolicy?.id]);

  async function handleAssignCompOff(event: FormEvent) {
    event.preventDefault();
    setAssignCompOffError(null);
    setIsAssigningCompOff(true);
    try {
      await assignCompOffPolicy({ employeeIds: [employee.id], compOffPolicyId: assignCompOffPolicyId || null });
      refreshShiftSummary();
    } catch (err) {
      setAssignCompOffError(extractError(err, 'Could not assign this Comp-Off Policy. Please try again.'));
    } finally {
      setIsAssigningCompOff(false);
    }
  }

  // This employee's own earned comp-off credits, with their expiry dates —
  // so an admin can see at a glance whether one is about to go to waste,
  // without leaving this modal to cross-reference the company-wide
  // Approvals > Comp-Off tab. Independent of canAssignCompOff (comp_off:read
  // vs comp_off_policy:assign are different grants) and independent of
  // whether the employee is currently enrolled — a credit already earned
  // stays visible/spendable even if they're later un-enrolled.
  const canReadCompOffCredits = hasPermission('comp_off:read');
  const [compOffCredits, setCompOffCredits] = useState<CompOffCredit[]>([]);

  function refreshCompOffCredits() {
    if (!canReadCompOffCredits) return;
    listCompOffCredits({ employeeId: employee.id, limit: 50 })
      .then((result) => setCompOffCredits(result.data))
      .catch(() => setCompOffCredits([]));
  }

  useEffect(() => {
    refreshCompOffCredits();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employee.id, canReadCompOffCredits]);

  // Soft toggle — never deletes the employee. Deactivating also blocks their
  // ESS login immediately (see employee.service.js::setEmployeeActiveStatus);
  // reactivating (e.g. a rejoin) restores both in one step.
  async function handleToggleAccount() {
    const nextActive = !isAccountActive;
    if (!nextActive && !lastWorkingDate) {
      showToast('Enter the last working day first.');
      return;
    }
    const confirmed = await confirm({
      title: nextActive ? 'Activate employee account' : 'Deactivate employee account',
      message: nextActive
        ? `Reactivate ${employee.name ?? employee.employeeCode}'s account? Their ESS login (if any) will regain access immediately.`
        : `Deactivate ${employee.name ?? employee.employeeCode}'s account? Their ESS login (if any) will immediately lose access, and salary is paid only up to ${lastWorkingDate}. No data is deleted, and this can be reversed any time.`,
      confirmLabel: nextActive ? 'Activate' : 'Deactivate',
      variant: nextActive ? 'primary' : 'danger',
    });
    if (!confirmed) return;
    setIsTogglingAccount(true);
    try {
      await setEmployeeActive(employee.id, nextActive, nextActive ? undefined : lastWorkingDate);
      setIsAccountActive(nextActive);
      setLinkedUser((prev) => (prev ? { ...prev, isActive: nextActive } : prev));
    } catch (err) {
      showToast(extractError(err, "Could not update this employee's account status. Please try again."));
    } finally {
      setIsTogglingAccount(false);
    }
  }

  const [isDeleting, setIsDeleting] = useState(false);

  // Irreversible — unlike handleToggleAccount above (a reversible on/off
  // switch), this actually erases the Employee row and every record tied to
  // it (attendance, leave/OD/regularization/comp-off, documents, payroll,
  // face profile) plus their attendance videos on cloud storage. See
  // employee.service.js::deleteEmployee for exactly what gets removed.
  async function handleDeletePermanently() {
    const confirmed = await confirm({
      title: 'Delete employee permanently',
      message: `Permanently delete ${employee.name ?? employee.employeeCode}? This erases their attendance history (including recorded attendance videos on the cloud), leave/OD/regularization/comp-off records, documents, and payroll data. This cannot be undone.`,
      confirmLabel: 'Delete Permanently',
      variant: 'danger',
    });
    if (!confirmed) return;
    setIsDeleting(true);
    try {
      await deleteEmployee(employee.id);
      onUpdated();
    } catch (err) {
      showToast(extractError(err, 'Could not delete this employee. Please try again.'));
    } finally {
      setIsDeleting(false);
    }
  }

  async function handleCopyTransferActivationUrl() {
    if (!transferActivationUrl) return;
    await navigator.clipboard.writeText(transferActivationUrl);
    setIsTransferLinkCopied(true);
    setTimeout(() => setIsTransferLinkCopied(false), 2000);
  }

  // Doesn't call onUpdated() — same reasoning as handleInviteEss below, so
  // the success message/activation link stays visible instead of vanishing.
  async function handleResendInvite() {
    setResendError(null);
    setResendActivationToken(null);
    setIsResendingInvite(true);
    try {
      const result = await resendEmployeeInvite(employee.id);
      setResendActivationToken(result.activationToken ?? null);
      showToast(`Invitation re-sent to ${linkedUser?.email ?? 'the employee'}.`, 'success');
    } catch (err) {
      setResendError(extractError(err, 'Could not resend the invitation email. Please try again.'));
    } finally {
      setIsResendingInvite(false);
    }
  }

  async function handleTransferLogin(event: FormEvent) {
    event.preventDefault();
    setTransferLoginError(null);
    setIsTransferringLogin(true);
    try {
      const result = await transferEmployeeLogin(employee.id, transferLoginEmail);
      setTransferActivationToken(result.activationToken ?? null);
      setTransferInviteSent(true);
      // linkedUser stays the current login on purpose — it keeps working
      // until the new email's activation link is used, which is when the
      // backend switches over (auth.service.js::completeLoginTransfer).
    } catch (err) {
      // A failed email send rolls back the whole transfer, so this message
      // is the real reason nothing changed.
      setTransferLoginError(extractError(err, 'Could not send the new activation email. Please try again.'));
    } finally {
      setIsTransferringLogin(false);
    }
  }

  const [documents, setDocuments] = useState<EmployeeDocument[] | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<EmployeeDocument | null>(null);
  const [docType, setDocType] = useState('');
  const [docFile, setDocFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);

  useEffect(() => {
    if (activeTab !== 'documents' || documents !== null || !canReadDocs) return;
    listEmployeeDocuments(employee.id)
      .then(setDocuments)
      .catch(() => setDocsError('Could not load documents.'));
  }, [activeTab, documents, canReadDocs, employee.id]);

  const [documentRequests, setDocumentRequests] = useState<DocumentUploadRequest[] | null>(null);
  const [requestDocType, setRequestDocType] = useState('');
  const [requestNote, setRequestNote] = useState('');
  const [isRequestingDoc, setIsRequestingDoc] = useState(false);
  const [requestDocError, setRequestDocError] = useState<string | null>(null);
  const [cancellingRequestId, setCancellingRequestId] = useState<string | null>(null);

  useEffect(() => {
    if (activeTab !== 'documents' || documentRequests !== null || !canVerifyDocs) return;
    listDocumentRequests(employee.id)
      .then(setDocumentRequests)
      .catch(() => setDocumentRequests([]));
  }, [activeTab, documentRequests, canVerifyDocs, employee.id]);

  async function handleRequestDocument(event: FormEvent) {
    event.preventDefault();
    if (!requestDocType) return;
    setRequestDocError(null);
    setIsRequestingDoc(true);
    try {
      const request = await createDocumentRequest(employee.id, {
        documentType: requestDocType,
        note: requestNote || undefined,
      });
      setDocumentRequests((prev) => [request, ...(prev ?? [])]);
      setRequestDocType('');
      setRequestNote('');
    } catch (err) {
      setRequestDocError(extractError(err, 'Could not send this request. Please try again.'));
    } finally {
      setIsRequestingDoc(false);
    }
  }

  async function handleCancelRequest(request: DocumentUploadRequest) {
    setCancellingRequestId(request.id);
    try {
      const updated = await cancelDocumentRequest(employee.id, request.id);
      setDocumentRequests((prev) => (prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : prev));
    } catch {
      showToast('Could not cancel this request. Please try again.');
    } finally {
      setCancellingRequestId(null);
    }
  }

  const [powerLevels, setPowerLevels] = useState<PowerLevelMap>({});
  const [initialPowerLevels, setInitialPowerLevels] = useState<PowerLevelMap>({});
  const [isSavingPowers, setIsSavingPowers] = useState(false);
  const [powersError, setPowersError] = useState<string | null>(null);
  const [powersSuccess, setPowersSuccess] = useState(false);
  // Company-level powers can be limited to some brands of the company.
  const [powerBrands, setPowerBrands] = useState<PowerBrandMap>({});
  const [companyBrands, setCompanyBrands] = useState<PowerBrand[]>([]);

  useEffect(() => {
    if (activeTab !== 'powers' || !canManagePowers) return;
    // The `employee` prop comes from the list view (no customRole/levels
    // eager-load) — fetch the full record here instead, so each power
    // pre-selects at the level it's already granted at.
    Promise.all([listPowers(), getEmployee(employee.id), listPowerBrands(employee.id).catch((): PowerBrand[] => [])])
      .then(([catalog, freshEmployee, brands]) => {
        const levels = resolvePowerLevels(catalog, freshEmployee);
        setPowerLevels(levels);
        setInitialPowerLevels(levels);
        setPowerBrands(resolvePowerBrands(freshEmployee));
        setCompanyBrands(brands);
      })
      .catch(() => setPowersError('Could not load current powers.'));
  }, [activeTab, canManagePowers, employee.id]);

  // Doesn't call onUpdated() — same reasoning as the ESS-invite section
  // below (that also closes the modal), so the success message stays
  // visible instead of vanishing immediately.
  async function handleSavePowers() {
    setPowersError(null);
    setPowersSuccess(false);
    if (Object.entries(powerBrands).some(([key, ids]) => powerLevels[key] === 'company' && ids.length === 0)) {
      setPowersError('Tick at least one brand for each power limited to selected brands.');
      return;
    }
    setIsSavingPowers(true);
    try {
      // Company choices aren't shown here, so they're left as they are.
      await assignEmployeePowers(
        employee.id,
        powerLevels,
        undefined,
        companyBrands.length > 0 ? powerBrands : undefined
      );
      setInitialPowerLevels(powerLevels);
      setPowersSuccess(true);
    } catch (err) {
      setPowersError(extractError(err, 'Could not save powers. Please try again.'));
    } finally {
      setIsSavingPowers(false);
    }
  }

  const [leaveBalances, setLeaveBalances] = useState<LeaveBalance[] | null>(null);
  const [leaveBalancesError, setLeaveBalancesError] = useState<string | null>(null);
  // Both keyed by LeaveBalance.id — only holds a row once its input has been
  // touched, so "no edits yet" (Save disabled) is a plain empty-object check.
  const [editedAllotted, setEditedAllotted] = useState<Record<string, string>>({});
  const [editedUsed, setEditedUsed] = useState<Record<string, string>>({});
  const [leaveChangeReason, setLeaveChangeReason] = useState('');
  // Bumped after each save so the change history reloads.
  const [leaveHistoryKey, setLeaveHistoryKey] = useState(0);
  const [isSavingLeaves, setIsSavingLeaves] = useState(false);
  const [leavesSaveError, setLeavesSaveError] = useState<string | null>(null);
  const [leavesSaveSuccess, setLeavesSaveSuccess] = useState(false);

  const leaveBalanceYear = new Date().getFullYear();

  useEffect(() => {
    if (activeTab !== 'leaves' || !canReadLeaveBalances || leaveBalances !== null) return;
    listLeaveBalances({ employeeId: employee.id, year: leaveBalanceYear })
      .then(setLeaveBalances)
      .catch(() => setLeaveBalancesError('Could not load leave balances.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, canReadLeaveBalances, leaveBalances, employee.id]);

  function isRowChanged(b: LeaveBalance): boolean {
    return (
      (editedAllotted[b.id] !== undefined && Number(editedAllotted[b.id]) !== Number(b.allotted)) ||
      (editedUsed[b.id] !== undefined && Number(editedUsed[b.id]) !== Number(b.used))
    );
  }

  const hasLeaveChanges = leaveBalances?.some(isRowChanged) ?? false;

  // Doesn't call onUpdated() — same reasoning as handleSavePowers above, so
  // the success message stays visible instead of vanishing immediately.
  async function handleSaveLeaves() {
    if (!leaveBalances) return;
    const adjustments = leaveBalances
      .filter(isRowChanged)
      .map((b) => ({
        id: b.id,
        leaveTypeId: b.leaveTypeId,
        year: b.year,
        month: b.month,
        allotted: editedAllotted[b.id] !== undefined ? Number(editedAllotted[b.id]) : Number(b.allotted),
        used: editedUsed[b.id] !== undefined ? Number(editedUsed[b.id]) : Number(b.used),
      }));
    if (adjustments.length === 0) return;
    setLeavesSaveError(null);
    setLeavesSaveSuccess(false);
    setIsSavingLeaves(true);
    try {
      await bulkAdjustLeaveBalances({
        employeeId: employee.id,
        adjustments,
        reason: leaveChangeReason.trim() || undefined,
      });
      setLeaveChangeReason('');
      setLeaveHistoryKey((key) => key + 1);
      const refreshed = await listLeaveBalances({ employeeId: employee.id, year: leaveBalanceYear });
      setLeaveBalances(refreshed);
      setEditedAllotted({});
      setEditedUsed({});
      setLeavesSaveSuccess(true);
    } catch (err) {
      setLeavesSaveError(extractError(err, 'Could not save leave balances. Please try again.'));
    } finally {
      setIsSavingLeaves(false);
    }
  }

  async function handlePhotoSelect(file: File) {
    setIsSavingPhoto(true);
    try {
      const updated = await uploadEmployeePhoto(employee.id, file);
      setPhotoDownloadUrl(updated.photoDownloadUrl ?? null);
      onPhotoChanged?.();
    } catch {
      showToast('Could not upload the photo. Please try again.');
    } finally {
      setIsSavingPhoto(false);
    }
  }

  async function handlePhotoRemove() {
    setIsSavingPhoto(true);
    try {
      const updated = await removeEmployeePhoto(employee.id);
      setPhotoDownloadUrl(updated.photoDownloadUrl ?? null);
      onPhotoChanged?.();
    } catch {
      showToast('Could not remove the photo. Please try again.');
    } finally {
      setIsSavingPhoto(false);
    }
  }

  const isPeriodTypeSelected = employmentType === 'probation' || employmentType === 'intern';
  // Saving Probation/Intern -> anything else confirms the employee now.
  const isConfirmingNow = isInPeriod && !isPeriodTypeSelected;

  async function handleSaveDetails(event: FormEvent) {
    event.preventDefault();
    setDetailsError(null);
    setIsSavingDetails(true);
    try {
      await updateEmployee(employee.id, {
        employeeCode: employeeCode.trim() || null,
        designationId: designationId || null,
        employmentType,
        probationPeriodDays: probationPeriodDays ? Number(probationPeriodDays) : null,
        probationPeriodUnit,
        nextRosterGroupId: isPeriodTypeSelected ? nextRosterGroupId || null : null,
        yearlyCycleStartMonth: yearlyCycleStartMonth ? Number(yearlyCycleStartMonth) : null,
        status,
        dateOfJoining: dateOfJoining || null,
        dateOfBirth: dateOfBirth || null,
        gender: gender || null,
        managerId: managerIds[0] || null,
        hrEmployeeId: hrIds[0] || null,
        workState: workState || null,
        weekOffLeaveBlockedDays,
        ...(isExitStatus ? { lastWorkingDate: lastWorkingDate || null } : {}),
      });
      // Any manager beyond the first — a separate endpoint (employee_managers
      // is its own table), but saved together as one "Save Changes" action.
      await setEmployeeManagers(employee.id, managerIds.slice(1));
      onUpdated();
    } catch (err) {
      setDetailsError(extractError(err, 'Could not save changes. Please try again.'));
    } finally {
      setIsSavingDetails(false);
    }
  }

  async function handleTransfer(event: FormEvent) {
    event.preventDefault();
    setTransferError(null);
    setIsTransferring(true);
    try {
      await transferEmployee(employee.id, {
        brandId: usesBrands && transferBrandId !== currentBrandValue ? toApiBrandId(transferBrandId) : undefined,
        departmentId: transferDepartmentId !== employee.departmentId ? transferDepartmentId : undefined,
      });
      onUpdated();
    } catch (err) {
      setTransferError(extractError(err, 'Could not transfer this employee. Please try again.'));
    } finally {
      setIsTransferring(false);
    }
  }

  async function handleCopyEssActivationUrl() {
    if (!essActivationUrl) return;
    await navigator.clipboard.writeText(essActivationUrl);
    setIsEssLinkCopied(true);
    setTimeout(() => setIsEssLinkCopied(false), 2000);
  }

  // Doesn't call onUpdated() — that also closes the modal (see EmployeesPage),
  // which would hide the activation link right after it's produced. The
  // employee list picks up the new userId next time it's reloaded.
  async function handleInviteEss(event: FormEvent) {
    event.preventDefault();
    setEssInviteError(null);
    setIsInvitingEss(true);
    try {
      const result = await inviteEmployeeUser(employee.id, essEmail);
      setEssActivationToken(result.activationToken ?? null);
      setEssInviteSent(true);
    } catch (err) {
      // Backend now only creates the invite once the activation email is
      // confirmed sent (a failed send rolls back the whole invite), so this
      // message is the real reason nothing went out — not just a generic
      // catch-all.
      setEssInviteError(extractError(err, 'Could not send the invitation email. Please try again.'));
    } finally {
      setIsInvitingEss(false);
    }
  }

  async function handleUpload(event: FormEvent) {
    event.preventDefault();
    if (!docType || !docFile) return;
    setDocsError(null);
    setIsUploading(true);
    try {
      const doc = await uploadEmployeeDocument(employee.id, { type: docType, file: docFile });
      setDocuments((prev) => (prev ? [...prev, doc] : [doc]));
      setDocType('');
      setDocFile(null);
    } catch (err) {
      setDocsError(extractError(err, 'Could not upload this document. Please try again.'));
    } finally {
      setIsUploading(false);
    }
  }

  async function handleVerify(doc: EmployeeDocument) {
    try {
      const updated = await verifyEmployeeDocument(employee.id, doc.id);
      setDocuments((prev) => (prev ? prev.map((d) => (d.id === updated.id ? updated : d)) : prev));
    } catch {
      showToast('Could not verify this document.');
    }
  }

  const [rejectingDoc, setRejectingDoc] = useState<EmployeeDocument | null>(null);

  async function handleRejectConfirm(reason: string) {
    if (!rejectingDoc) return;
    const updated = await rejectEmployeeDocument(employee.id, rejectingDoc.id, reason);
    setDocuments((prev) => (prev ? prev.map((d) => (d.id === updated.id ? updated : d)) : prev));
    setRejectingDoc(null);
  }

  const [editingDocId, setEditingDocId] = useState<string | null>(null);
  const [editingDocType, setEditingDocType] = useState('');
  const [isSavingDocType, setIsSavingDocType] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);

  function handleStartEditDoc(doc: EmployeeDocument) {
    setEditingDocId(doc.id);
    setEditingDocType(doc.type);
  }

  async function handleSaveDocType(doc: EmployeeDocument) {
    if (!editingDocType.trim() || editingDocType === doc.type) {
      setEditingDocId(null);
      return;
    }
    setIsSavingDocType(true);
    try {
      const updated = await updateEmployeeDocument(employee.id, doc.id, editingDocType.trim());
      setDocuments((prev) => (prev ? prev.map((d) => (d.id === updated.id ? updated : d)) : prev));
      setEditingDocId(null);
    } catch {
      showToast('Could not update this document. Please try again.');
    } finally {
      setIsSavingDocType(false);
    }
  }

  async function handleDeleteDoc(doc: EmployeeDocument) {
    const confirmed = await confirm({
      title: 'Delete document',
      message: `Delete "${doc.type}"? This cannot be undone.`,
      confirmLabel: 'Delete',
      variant: 'danger',
    });
    if (!confirmed) return;
    setDeletingDocId(doc.id);
    try {
      await deleteEmployeeDocument(employee.id, doc.id);
      setDocuments((prev) => (prev ? prev.filter((d) => d.id !== doc.id) : prev));
    } catch {
      showToast('Could not delete this document. Please try again.');
    } finally {
      setDeletingDocId(null);
    }
  }

  return (
    <>
      <Modal
        title={employee.name ?? employee.employeeCode}
        onClose={onClose}
        widthClassName="max-w-2xl"
      tabs={
        <Tabs
          items={[
            { key: 'details', label: 'Details' },
            { key: 'documents', label: 'Documents' },
            { key: 'powers', label: 'Powers' },
            { key: 'leaves', label: 'Leaves' },
          ]}
          active={activeTab}
          onChange={(key) => setActiveTab(key as 'details' | 'documents' | 'powers' | 'leaves')}
        />
      }
    >
      {activeTab === 'details' && (
        <div className="space-y-6">
          {canUpdate ? (
            <PhotoUploadField
              previewUrl={photoDownloadUrl}
              onSelect={handlePhotoSelect}
              onRemove={photoDownloadUrl ? handlePhotoRemove : undefined}
              isBusy={isSavingPhoto}
            />
          ) : (
            <div className="flex items-center gap-4">
              <Avatar src={photoDownloadUrl} size="xl" />
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-xl border border-border bg-page px-4 py-3 text-sm">
            <p className="text-ink-muted">Employee Code</p>
            <p className="text-ink">{employee.employeeCode ?? 'Not set'}</p>
            {usesBrands && (
              <>
                <p className="text-ink-muted">Brand</p>
                <p className="text-ink">
                  {employee.brandId ? brands.find((b) => b.id === employee.brandId)?.name ?? '—' : NO_BRAND_LABEL}
                </p>
              </>
            )}
            <p className="text-ink-muted">Department</p>
            <p className="text-ink">
              {departments.find((d) => d.id === employee.departmentId)?.name ?? '—'}
            </p>
            <p className="text-ink-muted">Status</p>
            <p>
              <Badge tone={statusTone(employee.status)}>{employee.status}</Badge>
            </p>
          </div>

          {!isSuperAdminViewer && <EmployeeFaceIdCard employeeId={employee.id} />}

          <div className="flex flex-col gap-3 rounded-xl border border-border bg-page px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium text-ink">Account Status</p>
              <p className="text-xs text-ink-muted">
                {isAccountActive
                  ? 'This employee is active. Their ESS login (if any) can log in normally.'
                  : 'This employee is deactivated. Their ESS login (if any) cannot log in. No data was deleted.'}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {canUpdate && isAccountActive && (
                <Input
                  id="employee-deactivate-date"
                  label="Last working day"
                  compact
                  title="If you deactivate: salary is paid up to this date"
                  type="date"
                  value={lastWorkingDate}
                  onChange={(event) => setLastWorkingDate(event.target.value)}
                />
              )}
              <Badge tone={isAccountActive ? 'success' : 'danger'}>
                {isAccountActive ? 'Active' : 'Inactive'}
              </Badge>
              {canUpdate && (
                <Button
                  type="button"
                  variant={isAccountActive ? 'danger' : 'secondary'}
                  isLoading={isTogglingAccount}
                  onClick={handleToggleAccount}
                >
                  {isAccountActive ? 'Deactivate' : 'Activate'}
                </Button>
              )}
            </div>
          </div>

          {shiftSummary && (
            <div className="space-y-3 border-t border-border pt-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Roster</p>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div className="rounded-lg border border-border bg-page px-4 py-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Assigned Roster</p>
                  <p className="mt-1 text-sm text-ink">
                    {rosterGroups.find((rg) => rg.id === employee.rosterGroupId)?.name ?? 'None — company/brand-wide defaults'}
                  </p>
                  {queuedRoster && (
                    <p className="mt-1 text-xs text-ink-muted">
                      Next: <span className="font-medium text-ink">{queuedRoster.name}</span>
                      {savedPeriodEnd ? ` from ${formatDisplayDate(addDaysToDate(savedPeriodEnd, 1))}` : ' after the period ends'}
                    </p>
                  )}
                </div>
                <div className="rounded-lg border border-border bg-page px-4 py-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Shift</p>
                  {shiftSummary.todayRoster?.shift ? (
                    <>
                      <p className="mt-1 text-sm text-ink">
                        {shiftSummary.todayRoster.shift.name} · {shiftSummary.todayRoster.shift.startTime.slice(0, 5)}–
                        {shiftSummary.todayRoster.shift.endTime.slice(0, 5)}
                        <span className="ml-1.5 text-xs text-warning">(published override)</span>
                      </p>
                      <p className="mt-1 text-xs text-ink-muted">
                        Week Off: {weeklyOffLabel(shiftSummary.todayRoster.shift.weeklyOffDays)}
                      </p>
                    </>
                  ) : shiftSummary.defaultShift ? (
                    <>
                      <p className="mt-1 text-sm text-ink">
                        {shiftSummary.defaultShift.name} · {shiftSummary.defaultShift.startTime.slice(0, 5)}–
                        {shiftSummary.defaultShift.endTime.slice(0, 5)}
                      </p>
                      <p className="mt-1 text-xs text-ink-muted">
                        Week Off: {weeklyOffLabel(shiftSummary.defaultShift.weeklyOffDays)}
                      </p>
                    </>
                  ) : (
                    <p className="mt-1 text-sm text-ink-muted">Following Roster / default shift</p>
                  )}
                </div>
                <div className="rounded-lg border border-border bg-page px-4 py-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Comp-Off</p>
                  {shiftSummary.compOffPolicy ? (
                    <p className="mt-1 text-sm">
                      <Badge tone="success">Active</Badge>
                      <span className="ml-1.5 text-ink-muted">{shiftSummary.compOffPolicy.name}</span>
                    </p>
                  ) : (
                    <p className="mt-1 text-sm">
                      <Badge tone="neutral">Not Enrolled</Badge>
                    </p>
                  )}
                </div>
              </div>

              {canUpdate && (
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="secondary" onClick={() => setIsChangeRosterModalOpen(true)}>
                    Change Roster
                  </Button>
                </div>
              )}

              {canAssignCompOff && (
                <form onSubmit={handleAssignCompOff} className="space-y-3">
                  {assignCompOffError && <p className="text-sm text-danger">{assignCompOffError}</p>}
                  <Select
                    id="employee-assign-comp-off"
                    label="Comp-Off Policy"
                    value={assignCompOffPolicyId}
                    onChange={(event) => setAssignCompOffPolicyId(event.target.value)}
                    placeholder="Not enrolled"
                    options={availableCompOffPolicies.map((p) => ({ value: p.id, label: p.name }))}
                  />
                  <p className="text-xs text-ink-muted">
                    Comp-off is opt-in — this employee earns no credit for working a holiday/week-off until
                    enrolled here.
                  </p>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      variant="secondary"
                      isLoading={isAssigningCompOff}
                      disabled={assignCompOffPolicyId === (shiftSummary?.compOffPolicy?.id ?? '')}
                    >
                      {assignCompOffPolicyId ? 'Assign Comp-Off' : 'Remove from Comp-Off'}
                    </Button>
                  </div>
                </form>
              )}

              {canReadCompOffCredits && compOffCredits.length > 0 && (
                <div>
                  <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Comp-Off Credits
                  </p>
                  <div className="overflow-x-auto rounded-lg border border-border">
                    <table className="w-full text-sm">
                      <thead className="bg-page text-xs text-ink-muted">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">Earned</th>
                          <th className="px-3 py-2 text-left font-medium">Expires</th>
                          <th className="px-3 py-2 text-left font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {compOffCredits.map((credit) => {
                          const daysLeft = credit.expiryDate ? daysUntil(credit.expiryDate) : null;
                          // Only a still-unused (approved) credit can be
                          // "wasted" — one already used/rejected/expired has
                          // nothing left to warn about.
                          const expiringSoon =
                            credit.status === 'approved' && daysLeft !== null && daysLeft >= 0 && daysLeft <= 14;
                          return (
                            <tr key={credit.id}>
                              <td className="px-3 py-2 text-ink">{formatDisplayDate(credit.earnedDate)}</td>
                              <td className="px-3 py-2">
                                <span className="text-ink">
                                  {credit.expiryDate ? formatDisplayDate(credit.expiryDate) : 'Never'}
                                </span>
                                {expiringSoon && (
                                  <span className="ml-1.5">
                                    <Badge tone="warning">
                                      {daysLeft === 0 ? 'Expires today' : `${daysLeft}d left`}
                                    </Badge>
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                <Badge tone={COMP_OFF_STATUS_TONE[credit.status]}>
                                  {credit.status === 'revoked' ? 'reverted' : credit.status.replace('_', ' ')}
                                </Badge>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          <form onSubmit={handleSaveDetails} className="space-y-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Edit Details</p>
            {detailsError && <p className="text-sm text-danger">{detailsError}</p>}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Input
                id="employee-code-edit"
                label="Employee Code"
                value={employeeCode}
                onChange={(event) => setEmployeeCode(event.target.value)}
                disabled={!canUpdate}
                placeholder="Not set"
              />
              <Select
                id="employee-designation-edit"
                label="Designation"
                value={designationId}
                onChange={(event) => setDesignationId(event.target.value)}
                disabled={!canUpdate}
                placeholder="No designation"
                options={availableDesignations.map((d) => ({ value: d.id, label: d.title }))}
              />
              <GroupManagerPicker
                id="employee-manager-edit"
                label="Manager"
                selectedIds={managerIds}
                onChange={setManagerIds}
                excludeEmployeeId={employee.id}
                disabled={!canUpdate}
                placeholder="No manager"
                helperText="Pick one or more from any company/brand. All must approve."
              />
              <GroupManagerPicker
                id="employee-hr-edit"
                label="HR"
                selectedIds={hrIds}
                onChange={setHrIds}
                excludeEmployeeId={employee.id}
                disabled={!canUpdate}
                placeholder="No HR"
                single
                flagNoLogin
                helperText="Name only. This HR accepts or rejects the employee's resignation."
              />
              <Input
                id="employee-doj-edit"
                label="Date of Joining"
                type="date"
                value={dateOfJoining}
                onChange={(event) => setDateOfJoining(event.target.value)}
                disabled={!canUpdate}
              />
              <Input
                id="employee-dob-edit"
                label="Date of Birth"
                type="date"
                value={dateOfBirth}
                onChange={(event) => setDateOfBirth(event.target.value)}
                disabled={!canUpdate}
              />
              <Select
                id="employee-gender-edit"
                label="Gender"
                value={gender}
                onChange={(event) => setGender(event.target.value as 'male' | 'female' | 'other' | '')}
                disabled={!canUpdate}
                placeholder="Not set"
                options={GENDER_OPTIONS}
              />
              <Select
                id="employee-type-edit"
                label="Employment Type"
                value={employmentType}
                onChange={(event) =>
                  setEmploymentType(event.target.value as typeof employmentType)
                }
                disabled={!canUpdate}
                options={EMPLOYMENT_TYPES}
              />
              <ProbationPeriodField
                id="employee-probation-days-edit"
                value={probationPeriodDays}
                onChange={setProbationPeriodDays}
                unit={probationPeriodUnit}
                onUnitChange={setProbationPeriodUnit}
                dateOfJoining={dateOfJoining}
                employmentType={employmentType}
                disabled={!canUpdate}
              />
              {isConfirmingNow && (
                <p className="text-xs text-warning sm:col-span-2">
                  Saving ends the {employee.employmentType === 'intern' ? 'internship' : 'probation'} period today: leaves
                  carry forward up to each leave type's limit
                  {queuedRoster ? ` and they move to "${queuedRoster.name}"` : ''}.
                </p>
              )}
              <RosterQueueFields
                idPrefix="employee-edit"
                rosterGroups={assignableRosterGroups}
                currentRosterGroupId={employee.rosterGroupId ?? ''}
                showNextRoster={isPeriodTypeSelected}
                nextRosterGroupId={nextRosterGroupId}
                onNextRosterChange={setNextRosterGroupId}
                endDate={probationEndDate(dateOfJoining, probationPeriodDays, probationPeriodUnit)}
                yearlyCycleStartMonth={yearlyCycleStartMonth}
                onYearlyCycleChange={setYearlyCycleStartMonth}
                disabled={!canUpdate}
              />
              <Select
                id="employee-status-edit"
                label="Status"
                value={status}
                onChange={(event) => setStatus(event.target.value as Employee['status'])}
                disabled={!canUpdate}
                options={STATUS_OPTIONS}
              />
              {isExitStatus && (
                <Input
                  id="employee-last-working-date"
                  label="Last working day (salary paid up to)"
                  type="date"
                  value={lastWorkingDate}
                  onChange={(event) => setLastWorkingDate(event.target.value)}
                  disabled={!canUpdate}
                />
              )}
              <Select
                id="employee-work-state-edit"
                label="Work State"
                value={workState}
                onChange={(event) => setWorkState(event.target.value)}
                disabled={!canUpdate}
                placeholder="Not set"
                options={INDIAN_STATES.map((state) => ({ value: state, label: state }))}
              />
            </div>
            {showWeekOffBlockField && (
              <div>
                <p className="mb-1.5 text-sm font-medium text-ink">Can't Take Leave On (optional)</p>
                <div className="flex flex-wrap gap-2">
                  {WEEKDAY_LABELS.map((label, day) => (
                    <button
                      key={day}
                      type="button"
                      onClick={() => toggleBlockedDay(day)}
                      disabled={!canUpdate}
                      className={[
                        'rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors',
                        weekOffLeaveBlockedDays.includes(day)
                          ? 'border-danger bg-danger/10 text-danger'
                          : 'border-border text-ink-muted hover:bg-page',
                      ].join(' ')}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-xs text-ink-muted">
                  This employee won't be able to apply Week Off Leave on the selected day(s) — any
                  other eligible day is unaffected.
                </p>
              </div>
            )}
            {canUpdate && (
              <div className="flex justify-end">
                <Button type="submit" isLoading={isSavingDetails}>
                  Save Changes
                </Button>
              </div>
            )}
          </form>

          {canTransfer && (
            <form onSubmit={handleTransfer} className="space-y-4 border-t border-border pt-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                {usesBrands ? 'Transfer Brand / Department' : 'Transfer Department'}
              </p>
              {transferError && <p className="text-sm text-danger">{transferError}</p>}
              <div className={usesBrands ? 'grid grid-cols-1 gap-4 sm:grid-cols-2' : ''}>
                {usesBrands && (
                  <Select
                    id="employee-transfer-brand"
                    label="Brand"
                    value={transferBrandId}
                    onChange={(event) => {
                      const nextBrandId = event.target.value;
                      setTransferBrandId(nextBrandId);
                      // Moving to a different Brand invalidates whichever
                      // Department was picked for the OLD Brand — drop it so
                      // the admin can't submit a cross-Brand combination the
                      // backend would reject anyway (see
                      // employee.service.js::assertOwnedByBrand).
                      setTransferDepartmentId((prev) =>
                        brandMatches(departments.find((d) => d.id === prev)?.brandId ?? null, nextBrandId) ? prev : ''
                      );
                    }}
                    options={[
                      ...brands.map((b) => ({ value: b.id, label: b.name })),
                      ...(allowNoBrand ? [{ value: NO_BRAND_VALUE, label: NO_BRAND_LABEL }] : []),
                    ]}
                  />
                )}
                <Select
                  id="employee-transfer-department"
                  label="Department"
                  value={transferDepartmentId}
                  onChange={(event) => setTransferDepartmentId(event.target.value)}
                  placeholder={usesBrands && transferBrandId ? 'Select a department' : undefined}
                  options={(usesBrands && transferBrandId
                    ? departments.filter((d) => brandMatches(d.brandId, transferBrandId))
                    : departments
                  ).map((d) => ({ value: d.id, label: d.name }))}
                />
              </div>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  variant="secondary"
                  isLoading={isTransferring}
                  disabled={
                    (!usesBrands || transferBrandId === currentBrandValue) &&
                    transferDepartmentId === employee.departmentId
                  }
                >
                  Transfer
                </Button>
              </div>
            </form>
          )}

          {canInviteEss && (
            <div className="space-y-4 border-t border-border pt-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                Employee Self-Service Access
              </p>

              {employee.userId && !essInviteSent && !transferInviteSent && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm text-ink-muted">Logs in with</p>
                      <p className="text-sm font-medium text-ink">
                        {linkedUser === undefined ? 'Loading…' : (linkedUser?.email ?? '—')}
                      </p>
                    </div>
                    {linkedUser &&
                      (linkedUser.status === 'invited' ? (
                        <Badge tone="warning">Invite Pending</Badge>
                      ) : (
                        <Badge tone={linkedUser.isActive ? 'success' : 'danger'}>
                          {linkedUser.isActive ? 'Login Active' : 'Login Inactive'}
                        </Badge>
                      ))}
                  </div>

                  {linkedUser?.status === 'invited' && (
                    <div className="space-y-2 rounded-xl border border-border bg-page p-3">
                      <p className="text-sm text-ink-muted">
                        This employee hasn't activated their login yet. If their link expired, send a fresh one to
                        the same email — older links stop working.
                      </p>
                      {resendError && <p className="text-sm text-danger">{resendError}</p>}
                      <Button type="button" variant="secondary" isLoading={isResendingInvite} onClick={handleResendInvite}>
                        Resend invitation
                      </Button>
                      {resendActivationUrl && (
                        <a
                          href={resendActivationUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block break-all text-xs text-primary hover:underline"
                        >
                          {resendActivationUrl}
                        </a>
                      )}
                    </div>
                  )}

                  {!isTransferFormOpen ? (
                    <Button type="button" variant="secondary" onClick={() => setIsTransferFormOpen(true)}>
                      Transfer to another email
                    </Button>
                  ) : (
                    <form onSubmit={handleTransferLogin} className="space-y-3">
                      <p className="text-sm text-ink-muted">
                        An activation link is sent to the new address. The current login keeps working until
                        that link is used — then the new email takes over and the old one is deactivated.
                      </p>
                      {transferLoginError && <p className="text-sm text-danger">{transferLoginError}</p>}
                      <Input
                        id="employee-transfer-login-email"
                        label="New Email"
                        type="email"
                        required
                        value={transferLoginEmail}
                        onChange={(event) => setTransferLoginEmail(event.target.value)}
                        placeholder="new-address@company.com"
                      />
                      <div className="flex justify-end gap-2">
                        <Button type="button" variant="secondary" onClick={() => setIsTransferFormOpen(false)}>
                          Cancel
                        </Button>
                        <Button type="submit" isLoading={isTransferringLogin}>
                          Transfer
                        </Button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {transferInviteSent && (
                <div className="space-y-3">
                  <p className="text-sm text-success">
                    Activation email sent to <span className="font-medium">{transferLoginEmail}</span>. Once it's
                    activated, that email takes over and{' '}
                    <span className="font-medium">{linkedUser?.email ?? 'the old login'}</span> is deactivated.
                  </p>
                  {transferActivationUrl && (
                    <div className="w-full rounded-xl border border-border bg-page p-3 text-left">
                      <p className="mb-1 text-xs font-medium text-ink-muted">
                        Activation link (dev only — no email provider configured yet):
                      </p>
                      <div className="flex items-center gap-2">
                        <a
                          href={transferActivationUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block flex-1 break-all text-xs text-primary hover:underline"
                        >
                          {transferActivationUrl}
                        </a>
                        <button
                          type="button"
                          onClick={handleCopyTransferActivationUrl}
                          aria-label="Copy activation link"
                          className="shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-card hover:text-ink"
                        >
                          {isTransferLinkCopied ? (
                            <Check className="h-3.5 w-3.5 text-success" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                          )}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!employee.userId && !essInviteSent && (
                <form onSubmit={handleInviteEss} className="space-y-4">
                  <p className="text-sm text-ink-muted">
                    Invite this employee to log in to the ESS portal and manage their own attendance, leave,
                    and profile.
                  </p>
                  {essInviteError && <p className="text-sm text-danger">{essInviteError}</p>}
                  <Input
                    id="employee-ess-email"
                    label="Email"
                    type="email"
                    required
                    value={essEmail}
                    onChange={(event) => setEssEmail(event.target.value)}
                    placeholder="employee@company.com"
                  />
                  <div className="flex justify-end">
                    <Button type="submit" variant="secondary" isLoading={isInvitingEss}>
                      Invite as ESS user
                    </Button>
                  </div>
                </form>
              )}

              {essInviteSent && (
                <div className="space-y-3">
                  <p className="text-sm text-success">
                    Invitation email sent to <span className="font-medium">{essEmail}</span>.
                  </p>
                  {essActivationUrl && (
                    <div className="w-full rounded-xl border border-border bg-page p-3 text-left">
                      <p className="mb-1 text-xs font-medium text-ink-muted">
                        Activation link (dev only — no email provider configured yet):
                      </p>
                      <div className="flex items-center gap-2">
                        <a
                          href={essActivationUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block flex-1 break-all text-xs text-primary hover:underline"
                        >
                          {essActivationUrl}
                        </a>
                        <button
                          type="button"
                          onClick={handleCopyEssActivationUrl}
                          aria-label="Copy activation link"
                          className="shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-card hover:text-ink"
                        >
                          {isEssLinkCopied ? (
                            <Check className="h-3.5 w-3.5 text-success" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                          )}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {canDelete && (
            <div className="space-y-3 border-t border-border pt-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-danger">Danger Zone</p>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/5 px-4 py-3">
                <div>
                  <p className="text-sm font-medium text-ink">Delete Permanently</p>
                  <p className="text-xs text-ink-muted">
                    Erases this employee and all their records — attendance (including cloud
                    videos), leave/OD/regularization/comp-off, documents, and payroll. Cannot be
                    undone.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="danger"
                  isLoading={isDeleting}
                  onClick={handleDeletePermanently}
                >
                  <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                  Delete Permanently
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'documents' && (
        <div className="space-y-4">
          {!canReadDocs && <p className="text-sm text-ink-muted">You don&apos;t have access to documents.</p>}
          {canReadDocs && (
            <>
              {docsError && <p className="text-sm text-danger">{docsError}</p>}
              {documents === null && <p className="text-sm text-ink-muted">Loading…</p>}
              {documents?.length === 0 && <p className="text-sm text-ink-muted">No documents uploaded yet.</p>}
              {documents && documents.length > 0 && (
                <div className="space-y-2">
                  {documents.map((doc) => {
                    const isEditing = editingDocId === doc.id;
                    const canChange = canUploadDocs && doc.status !== 'verified';
                    const decidedLabel =
                      doc.status === 'verified' ? 'Verified' : doc.status === 'rejected' ? 'Rejected' : null;
                    return (
                      <div key={doc.id} className="rounded-xl border border-border px-4 py-2.5">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex flex-1 items-center gap-2.5">
                            <FileText className="h-4 w-4 shrink-0 text-ink-muted" strokeWidth={1.75} />
                            <div className="min-w-0 flex-1">
                              {isEditing ? (
                                <div className="flex items-center gap-2">
                                  <input
                                    autoFocus
                                    value={editingDocType}
                                    onChange={(event) => setEditingDocType(event.target.value)}
                                    onKeyDown={(event) => {
                                      if (event.key === 'Enter') handleSaveDocType(doc);
                                      if (event.key === 'Escape') setEditingDocId(null);
                                    }}
                                    className="w-full rounded-lg border border-border px-2 py-1 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => handleSaveDocType(doc)}
                                    disabled={isSavingDocType}
                                    aria-label="Save"
                                    className="shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-page hover:text-success disabled:opacity-50"
                                  >
                                    <Check className="h-3.5 w-3.5" strokeWidth={2} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingDocId(null)}
                                    aria-label="Cancel"
                                    className="shrink-0 rounded-md p-1.5 text-ink-muted hover:bg-page hover:text-ink"
                                  >
                                    <X className="h-3.5 w-3.5" strokeWidth={2} />
                                  </button>
                                </div>
                              ) : (
                                <p className="text-sm font-medium text-ink">{doc.type}</p>
                              )}
                              {doc.fileDownloadUrl ? (
                                <button
                                  type="button"
                                  onClick={() => setPreviewDoc(doc)}
                                  className="text-xs text-primary hover:underline"
                                >
                                  View file
                                </button>
                              ) : (
                                <span className="text-xs text-ink-muted">File unavailable</span>
                              )}
                              {decidedLabel && (
                                <p className="mt-0.5 text-xs text-ink-muted">
                                  {decidedLabel} by {holidayAuditName(doc.verifier) ?? 'someone no longer in the system'}
                                  {doc.verifiedAt ? ` on ${formatDisplayDateTime(doc.verifiedAt)}` : ''}
                                </p>
                              )}
                              {doc.status === 'rejected' && doc.rejectionReason && (
                                <p className="mt-0.5 text-xs text-danger">Reason: {doc.rejectionReason}</p>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Badge
                              tone={docStatusTone(doc.status)}
                              title={doc.status === 'rejected' ? doc.rejectionReason ?? undefined : undefined}
                            >
                              {doc.status === 'verified' ? 'Verified' : doc.status === 'rejected' ? 'Rejected' : 'Pending'}
                            </Badge>
                            {canVerifyDocs && doc.status !== 'verified' && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleVerify(doc)}
                                  aria-label={`Verify ${doc.type}`}
                                  title="Verify"
                                  className="rounded-md p-1.5 text-ink-muted hover:bg-page hover:text-success"
                                >
                                  <CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRejectingDoc(doc)}
                                  aria-label={`Reject ${doc.type}`}
                                  title="Reject"
                                  className="rounded-md p-1.5 text-ink-muted hover:bg-danger/10 hover:text-danger"
                                >
                                  <X className="h-4 w-4" strokeWidth={1.75} />
                                </button>
                              </>
                            )}
                            {canChange && !isEditing && (
                              <button
                                type="button"
                                onClick={() => handleStartEditDoc(doc)}
                                aria-label={`Edit ${doc.type}`}
                                title="Edit title"
                                className="rounded-md p-1.5 text-ink-muted hover:bg-page hover:text-ink"
                              >
                                <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                            )}
                            {canChange && (
                              <button
                                type="button"
                                onClick={() => handleDeleteDoc(doc)}
                                disabled={deletingDocId === doc.id}
                                aria-label={`Delete ${doc.type}`}
                                title="Delete"
                                className="rounded-md p-1.5 text-ink-muted hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {canVerifyDocs && (
                <div className="space-y-3 border-t border-border pt-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                    Requested Documents
                  </p>
                  {documentRequests && documentRequests.filter((r) => r.status === 'pending').length > 0 && (
                    <div className="space-y-2">
                      {documentRequests
                        .filter((r) => r.status === 'pending')
                        .map((request) => (
                          <div
                            key={request.id}
                            className="flex items-center justify-between rounded-xl border border-border px-4 py-2.5"
                          >
                            <div>
                              <p className="text-sm font-medium text-ink">{request.documentType}</p>
                              {request.note && <p className="text-xs text-ink-muted">{request.note}</p>}
                              <p className="text-xs text-ink-muted">
                                Requested by {holidayAuditName(request.requestedBy) ?? 'someone no longer in the system'}
                                {' · '}
                                {formatDisplayDateTime(request.createdAt)}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <Badge tone="warning">Pending</Badge>
                              <button
                                type="button"
                                onClick={() => handleCancelRequest(request)}
                                disabled={cancellingRequestId === request.id}
                                className="rounded-md p-1.5 text-ink-muted hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                                aria-label={`Cancel request for ${request.documentType}`}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                  {documentRequests && documentRequests.filter((r) => r.status === 'pending').length === 0 && (
                    <p className="text-sm text-ink-muted">No pending document requests.</p>
                  )}

                  <form onSubmit={handleRequestDocument} className="space-y-4">
                    {requestDocError && <p className="text-sm text-danger">{requestDocError}</p>}
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <Input
                        id="request-doc-type"
                        label="Document to request"
                        required
                        value={requestDocType}
                        onChange={(event) => setRequestDocType(event.target.value)}
                        placeholder="e.g. Aadhaar Card"
                      />
                      <Input
                        id="request-doc-note"
                        label="Note (optional)"
                        value={requestNote}
                        onChange={(event) => setRequestNote(event.target.value)}
                        placeholder="e.g. Please re-upload, previous copy was blurry"
                      />
                    </div>
                    <p className="text-xs text-ink-muted">
                      The employee gets a notification right away asking them to upload this document.
                    </p>
                    <div className="flex justify-end">
                      <Button type="submit" variant="secondary" isLoading={isRequestingDoc} disabled={!requestDocType}>
                        Request Document
                      </Button>
                    </div>
                  </form>
                </div>
              )}

              {canUploadDocs && (
                <form onSubmit={handleUpload} className="space-y-4 border-t border-border pt-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Add Document</p>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Input
                      id="doc-type"
                      label="Type"
                      required
                      value={docType}
                      onChange={(event) => setDocType(event.target.value)}
                      placeholder="e.g. PAN Card"
                    />
                    <FileUploadField file={docFile} onSelect={setDocFile} disabled={isUploading} />
                  </div>
                  <div className="flex justify-end">
                    <Button type="submit" variant="secondary" isLoading={isUploading} disabled={!docType || !docFile}>
                      Add Document
                    </Button>
                  </div>
                </form>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === 'powers' && (
        <div className="space-y-4">
          {!canManagePowers && <p className="text-sm text-ink-muted">You don&apos;t have access to manage powers.</p>}
          {canManagePowers && (
            <>
              <p className="text-sm text-ink-muted">
                Hand-pick extra capabilities for this employee, independent of their role, and choose how far
                each one reaches.
              </p>
              {powersError && <p className="text-sm text-danger">{powersError}</p>}
              {powersSuccess && <p className="text-sm text-success">Powers updated.</p>}
              <PowerAssignment
                value={powerLevels}
                onChange={setPowerLevels}
                initialValue={initialPowerLevels}
                employeeHasBrand={!!employee.brandId}
                brands={powerBrands}
                onBrandsChange={setPowerBrands}
                companyBrands={companyBrands}
              />
              <div className="flex justify-end">
                <Button onClick={handleSavePowers} isLoading={isSavingPowers}>
                  Save Powers
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {activeTab === 'leaves' && (
        <div className="space-y-4">
          {!canReadLeaveBalances && (
            <p className="text-sm text-ink-muted">You don&apos;t have access to leave balances.</p>
          )}
          {canReadLeaveBalances && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-page px-4 py-3">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Calendar className="h-4.5 w-4.5" strokeWidth={1.75} />
                  </span>
                  <div>
                    <p className="text-sm font-medium text-ink">Leave Balance · {leaveBalanceYear}</p>
                    <p className="text-xs text-ink-muted">
                      {canAdjustLeaveBalances
                        ? 'Edit Allotted or Used below, then save.'
                        : 'Read-only — you do not have permission to edit this.'}
                    </p>
                  </div>
                </div>
                {canAdjustLeaveBalances && leaveBalances && leaveBalances.length > 0 && (
                  <Button onClick={handleSaveLeaves} isLoading={isSavingLeaves} disabled={!hasLeaveChanges}>
                    <Save className="h-4 w-4" strokeWidth={1.75} />
                    Save Changes
                  </Button>
                )}
              </div>

              {leaveBalancesError && <p className="text-sm text-danger">{leaveBalancesError}</p>}
              {leaveBalances === null && !leaveBalancesError && (
                <p className="text-sm text-ink-muted">Loading…</p>
              )}
              {leaveBalances?.length === 0 && (
                <p className="text-sm text-ink-muted">
                  No leave balances yet — this fills in once a Roster with a Leave Policy is assigned.
                </p>
              )}

              {leaveBalances && leaveBalances.length > 0 && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {leaveBalances.map((b) => {
                    const editedAllottedValue = editedAllotted[b.id];
                    const editedUsedValue = editedUsed[b.id];
                    const allottedDisplay = editedAllottedValue ?? String(b.allotted);
                    const usedDisplay = editedUsedValue ?? String(b.used);
                    const parsedAllotted =
                      editedAllottedValue !== undefined ? Number(editedAllottedValue) : Number(b.allotted);
                    const parsedUsed = editedUsedValue !== undefined ? Number(editedUsedValue) : Number(b.used);
                    const liveBalance =
                      Number.isFinite(parsedAllotted) && Number.isFinite(parsedUsed)
                        ? Math.round((parsedAllotted - parsedUsed) * 100) / 100
                        : Number(b.balance);
                    const usagePct =
                      parsedAllotted > 0 ? Math.min(100, Math.max(0, (parsedUsed / parsedAllotted) * 100)) : 0;
                    const isOverUsed = liveBalance < 0;
                    const rowChanged = isRowChanged(b);

                    return (
                      <div
                        key={b.id}
                        className={[
                          'rounded-xl border bg-page p-4 transition-colors',
                          rowChanged ? 'border-primary/40 bg-primary-light' : 'border-border',
                        ].join(' ')}
                      >
                        <div className="mb-3 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-ink">{b.leaveType?.name ?? 'Unknown'}</p>
                            {balancePeriodLabel(b) && (
                              <p className="text-xs text-ink-muted">
                                {balancePeriodLabel(b)}
                                {Number(b.carriedForward) > 0 && ` · ${Number(b.carriedForward)} carried forward`}
                                {Number(b.carriedForward) < 0 && ` · ${-Number(b.carriedForward)} deducted (over-used last period)`}
                              </p>
                            )}
                          </div>
                          {b.month && <Badge tone="neutral">This month</Badge>}
                        </div>

                        <div className="mb-3 h-1.5 w-full overflow-hidden rounded-full bg-border">
                          <div
                            className={`h-full rounded-full transition-all ${isOverUsed ? 'bg-danger' : 'bg-primary'}`}
                            style={{ width: `${usagePct}%` }}
                          />
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <label
                              htmlFor={`leave-allotted-${b.id}`}
                              className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-ink-muted"
                            >
                              Allotted
                            </label>
                            {canAdjustLeaveBalances ? (
                              <input
                                id={`leave-allotted-${b.id}`}
                                type="number"
                                step="0.5"
                                min="0"
                                value={allottedDisplay}
                                onChange={(event) =>
                                  setEditedAllotted((prev) => ({ ...prev, [b.id]: event.target.value }))
                                }
                                className="w-full rounded-md border border-border bg-card px-2 py-1.5 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                              />
                            ) : (
                              <p className="px-0.5 py-1.5 text-sm text-ink">{b.allotted}</p>
                            )}
                          </div>
                          <div>
                            <label
                              htmlFor={`leave-used-${b.id}`}
                              className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-ink-muted"
                            >
                              Used
                            </label>
                            {canAdjustLeaveBalances ? (
                              <input
                                id={`leave-used-${b.id}`}
                                type="number"
                                step="0.5"
                                min="0"
                                value={usedDisplay}
                                onChange={(event) =>
                                  setEditedUsed((prev) => ({ ...prev, [b.id]: event.target.value }))
                                }
                                className="w-full rounded-md border border-border bg-card px-2 py-1.5 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                              />
                            ) : (
                              <p className="px-0.5 py-1.5 text-sm text-ink">{b.used}</p>
                            )}
                          </div>
                          <div>
                            <p className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-ink-muted">
                              Balance
                            </p>
                            <p className={`px-0.5 py-1.5 text-sm font-semibold ${isOverUsed ? 'text-danger' : 'text-ink'}`}>
                              {liveBalance}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {canAdjustLeaveBalances && hasLeaveChanges && (
                <Input
                  id="leave-change-reason"
                  label="Reason (optional)"
                  value={leaveChangeReason}
                  maxLength={500}
                  onChange={(event) => setLeaveChangeReason(event.target.value)}
                />
              )}

              {leavesSaveError && <p className="text-sm text-danger">{leavesSaveError}</p>}
              {leavesSaveSuccess && (
                <p className="text-sm text-success">Leave balances updated — the employee has been notified.</p>
              )}

              <LeaveBalanceHistory key={leaveHistoryKey} employeeId={employee.id} />
            </>
          )}
        </div>
      )}
      </Modal>
      {previewDoc && (
        <FilePreviewModal
          title={previewDoc.type}
          fileUrl={previewDoc.fileUrl}
          previewUrl={previewDoc.fileDownloadUrl}
          downloadUrl={previewDoc.fileAttachmentUrl}
          onClose={() => setPreviewDoc(null)}
        />
      )}
      {rejectingDoc && (
        <RejectReasonModal
          title={`Reject ${rejectingDoc.type}`}
          onClose={() => setRejectingDoc(null)}
          onConfirm={handleRejectConfirm}
        />
      )}
      {isChangeRosterModalOpen && (
        <ChangeRosterModal
          employeeId={employee.id}
          currentRosterGroupId={employee.rosterGroupId}
          rosterGroups={availableRosterGroups}
          onClose={() => setIsChangeRosterModalOpen(false)}
          onChanged={handleRosterChanged}
        />
      )}
    </>
  );
}
