import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Bookmark, CalendarRange, CalendarX, Clock, FileText, Layers, MapPin, Tag, Undo2, User } from 'lucide-react';
import { Tabs } from '../../components/ui/Tabs';
import { FilterSelect } from '../../components/ui/FilterSelect';
import { Pagination } from '../../components/ui/Pagination';
import { SearchInput } from '../../components/ui/SearchInput';
import { Button } from '../../components/ui/Button';
import { EmptyStateCard } from '../../components/EmptyStateCard';
import { RejectReasonModal } from '../../components/RejectReasonModal';
import { ApproveRegularizationModal } from '../../components/ApproveRegularizationModal';
import { ApprovalHistoryModal } from '../../components/ApprovalHistoryModal';
import { RequestCard, RequestCardSkeleton, RequestStatusBadge } from '../../components/RequestCard';
import { ManagerApprovalStatus } from '../../components/ManagerApprovalStatus';
import { useAuth } from '../../context/auth-context';
import { useConfirm } from '../../context/confirm-context';
import {
  approveCompOffCredit,
  approveLeaveRequest,
  approveOdRequest,
  approveRegularization,
  getCompOffHistory,
  getLeaveRequestHistory,
  getOdRequestHistory,
  getRegularizationHistory,
  listCompOffCredits,
  listLeaveRequests,
  listOdRequests,
  listRegularizations,
  rejectCompOffCredit,
  rejectLeaveRequest,
  rejectOdRequest,
  rejectRegularization,
  revokeCompOffCredit,
  revokeLeaveRequest,
  revokeOdRequest,
  revokeRegularization,
  type AttendanceRegularization,
  type CompOffCredit,
  type LeaveRequest,
  type OdRequest,
  type RequestEmployee,
} from '../../api/companyAdmin/approvals';
import { listEmployees } from '../../api/companyAdmin/employees';
import { listBrands } from '../../api/companyAdmin/org';
import type { Brand, Employee } from '../../api/tenancy';
import { AssignCompOffModal } from './components/AssignCompOffModal';
import { formatDisplayDate, formatDisplayDateTime, formatDisplayTime } from '../../utils/dateDisplay';
import { apiErrorMessage } from '../../utils/apiError';

function formatRequestedTimes(r: AttendanceRegularization): string {
  if (!r.requestedCheckIn && !r.requestedCheckOut) return '—';
  return `${formatDisplayTime(r.requestedCheckIn)} → ${formatDisplayTime(r.requestedCheckOut)}`;
}

function employeeLabel(employee: RequestEmployee | undefined, employeeId: string) {
  return employee ? [employee.name, employee.employeeCode].filter(Boolean).join(' · ') : employeeId;
}

type Tab = 'leave' | 'od' | 'regularization' | 'compOff';

// 9 = three full rows of the 3-column card grid.
const LIMIT = 9;

interface ApprovalsPageProps {
  // Merged into every list call's params — set by the Brand Admin portal
  // (brandId) or the Group Admin portal's read-only company drill-in
  // (companyId). Approve/reject buttons stay hidden or shown purely by
  // hasPermission(), so this component needs no other change to serve both
  // a scoped, actionable Brand Admin view and a read-only Group Admin view.
  extraParams?: { companyId?: string; brandId?: string };
}

export function ApprovalsPage({ extraParams = {} }: ApprovalsPageProps = {}) {
  const { hasPermission } = useAuth();
  const confirm = useConfirm();
  // Lets the notification bell deep-link straight into a tab (e.g. clicking
  // a "new OD request" notification lands on ?tab=od) instead of always
  // defaulting to Leave Requests.
  const [searchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const initialTab: Tab = (['leave', 'od', 'regularization', 'compOff'] as Tab[]).includes(requestedTab as Tab)
    ? (requestedTab as Tab)
    : 'leave';
  const [activeTab, setActiveTab] = useState<Tab>(initialTab);
  const [statusFilter, setStatusFilter] = useState('');
  const [brandFilter, setBrandFilter] = useState('');
  const [brands, setBrands] = useState<Brand[]>([]);
  const [offset, setOffset] = useState(0);
  // searchInput follows every keystroke; search is the debounced value that
  // actually hits the API.
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    const trimmed = searchInput.trim();
    const timer = setTimeout(() => {
      if (trimmed === search) return;
      setOffset(0);
      setSearch(trimmed);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput, search]);

  // Only Company Admin's own view gets to pick a Brand. Brand Admin's own
  // view already has one fixed by extraParams.brandId, and a second filter
  // on top of that would be redundant (and would leak sibling Brand names
  // into a portal that's deliberately hidden them everywhere else — see
  // OrganizationPage.tsx's Brands-tab removal). Group Admin's read-only
  // company drill-in (extraParams.companyId) is skipped too — listBrands()
  // below has no companyId override, so it can't resolve the drilled-into
  // company's own Brands from here.
  const showBrandFilter = !extraParams.brandId && !extraParams.companyId;

  useEffect(() => {
    if (!showBrandFilter) return;
    listBrands()
      .then(setBrands)
      .catch(() => {
        /* non-critical — the Brand filter just stays hidden */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [odRequests, setOdRequests] = useState<OdRequest[]>([]);
  const [regularizations, setRegularizations] = useState<AttendanceRegularization[]>([]);
  const [compOffCredits, setCompOffCredits] = useState<CompOffCredit[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ tab: Tab; id: string } | null>(null);
  const [approveRegularizationTarget, setApproveRegularizationTarget] = useState<AttendanceRegularization | null>(
    null
  );
  const [historyTarget, setHistoryTarget] = useState<{ tab: Tab; id: string } | null>(null);
  const [revertTarget, setRevertTarget] = useState<{ tab: 'leave' | 'od' | 'compOff' | 'regularization'; id: string } | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [showAssignCompOff, setShowAssignCompOff] = useState(false);

  const statusOptions =
    activeTab === 'compOff'
      ? [
          { value: 'pending_approval', label: 'Pending' },
          { value: 'approved', label: 'Approved' },
          { value: 'rejected', label: 'Rejected' },
          { value: 'expired', label: 'Expired' },
          { value: 'used', label: 'Used' },
          { value: 'revoked', label: 'Reverted' },
        ]
      : [
          { value: 'pending', label: 'Pending' },
          { value: 'approved', label: 'Approved' },
          { value: 'rejected', label: 'Rejected' },
          { value: 'revoked', label: 'Reverted' },
        ];

  async function load() {
    setIsLoading(true);
    setError(null);
    try {
      const params = {
        status: statusFilter || undefined,
        search: search || undefined,
        brandId: showBrandFilter ? brandFilter || undefined : undefined,
        limit: LIMIT,
        offset,
        ...extraParams,
      };
      if (activeTab === 'leave') {
        const result = await listLeaveRequests(params);
        setLeaveRequests(result.data);
        setTotal(result.pagination.total);
      } else if (activeTab === 'od') {
        const result = await listOdRequests(params);
        setOdRequests(result.data);
        setTotal(result.pagination.total);
      } else if (activeTab === 'regularization') {
        const result = await listRegularizations(params);
        setRegularizations(result.data);
        setTotal(result.pagination.total);
      } else {
        const result = await listCompOffCredits(params);
        setCompOffCredits(result.data);
        setTotal(result.pagination.total);
      }
    } catch {
      setError('Could not load approvals.');
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, statusFilter, brandFilter, search, offset]);

  // Only needed to populate the "Assign Comp-Off" employee picker — lazy so
  // a caller without comp_off:credit never pays for this extra request.
  useEffect(() => {
    if (activeTab === 'compOff' && hasPermission('comp_off:credit') && employees.length === 0) {
      listEmployees({ status: 'active', limit: 100, ...extraParams })
        .then((result) => setEmployees(result.data))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  function switchTab(tab: Tab) {
    setActiveTab(tab);
    setStatusFilter('');
    setOffset(0);
  }

  async function handleLeaveApprove(id: string) {
    const confirmed = await confirm({
      title: 'Approve leave request',
      message: 'Approve this leave request?',
      confirmLabel: 'Approve',
      variant: 'primary',
    });
    if (!confirmed) return;
    try {
      await approveLeaveRequest(id);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not approve this leave request.'));
      return;
    }
    load();
  }
  async function handleOdApprove(id: string) {
    const confirmed = await confirm({
      title: 'Approve OD request',
      message: 'Approve this on-duty request?',
      confirmLabel: 'Approve',
      variant: 'primary',
    });
    if (!confirmed) return;
    try {
      await approveOdRequest(id);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not approve this OD request.'));
      return;
    }
    load();
  }
  async function confirmRegularizationApprove(overrides: { checkInTime?: string; checkOutTime?: string }) {
    if (!approveRegularizationTarget) return;
    try {
      await approveRegularization(approveRegularizationTarget.id, overrides);
    } catch (err) {
      setApproveRegularizationTarget(null);
      setError(apiErrorMessage(err, 'Could not approve this regularization.'));
      return;
    }
    setApproveRegularizationTarget(null);
    load();
  }
  async function handleCompOffApprove(id: string) {
    const confirmed = await confirm({
      title: 'Approve comp-off credit',
      message: 'Approve this comp-off credit?',
      confirmLabel: 'Approve',
      variant: 'primary',
    });
    if (!confirmed) return;
    try {
      await approveCompOffCredit(id);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not approve this comp-off credit.'));
      return;
    }
    load();
  }

  async function confirmReject(reason: string) {
    if (!rejectTarget) return;
    const { tab, id } = rejectTarget;
    if (tab === 'leave') await rejectLeaveRequest(id, reason);
    else if (tab === 'od') await rejectOdRequest(id, reason);
    else if (tab === 'regularization') await rejectRegularization(id, reason);
    else await rejectCompOffCredit(id, reason);
    setRejectTarget(null);
    load();
  }

  async function confirmRevert(reason: string) {
    if (!revertTarget) return;
    try {
      if (revertTarget.tab === 'leave') await revokeLeaveRequest(revertTarget.id, reason);
      else if (revertTarget.tab === 'od') await revokeOdRequest(revertTarget.id, reason);
      else if (revertTarget.tab === 'regularization') await revokeRegularization(revertTarget.id, reason);
      else await revokeCompOffCredit(revertTarget.id, reason);
    } catch (err) {
      setRevertTarget(null);
      setError(apiErrorMessage(err, 'Could not revert this request.'));
      return;
    }
    setRevertTarget(null);
    load();
  }

  function loadHistory() {
    if (!historyTarget) return Promise.resolve([]);
    const { tab, id } = historyTarget;
    if (tab === 'leave') return getLeaveRequestHistory(id, extraParams.companyId);
    if (tab === 'od') return getOdRequestHistory(id, extraParams.companyId);
    if (tab === 'regularization') return getRegularizationHistory(id, extraParams.companyId);
    return getCompOffHistory(id, extraParams.companyId);
  }

  return (
    <div>
      <Tabs
        items={[
          { key: 'leave', label: 'Leave Requests' },
          { key: 'od', label: 'OD Requests' },
          { key: 'regularization', label: 'Regularizations' },
          { key: 'compOff', label: 'Comp-Off Credits' },
        ]}
        active={activeTab}
        onChange={(key) => switchTab(key as Tab)}
      />

      <div className="mb-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <SearchInput placeholder="Search employee name or code" value={searchInput} onChange={setSearchInput} />
          <FilterSelect
            value={statusFilter}
            onChange={(value) => {
              setOffset(0);
              setStatusFilter(value);
            }}
            placeholder="All statuses"
            ariaLabel="Filter by status"
            options={statusOptions}
          />
          {showBrandFilter && brands.length > 0 && (
            <FilterSelect
              value={brandFilter}
              onChange={(value) => {
                setOffset(0);
                setBrandFilter(value);
              }}
              placeholder="All brands"
              ariaLabel="Filter by brand"
              options={brands.map((b) => ({ value: b.id, label: b.name }))}
            />
          )}
        </div>
        {activeTab === 'compOff' && hasPermission('comp_off:credit') && (
          <Button type="button" onClick={() => setShowAssignCompOff(true)}>
            Assign Comp-Off
          </Button>
        )}
      </div>

      {error && <p className="mb-3 text-sm text-danger">{error}</p>}

      {activeTab === 'leave' && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {isLoading && <RequestCardSkeleton />}
            {!isLoading && leaveRequests.length === 0 && (
              <div className="sm:col-span-2 xl:col-span-3">
                <EmptyStateCard icon={FileText} title="No leave requests" description="Leave requests will show up here." />
              </div>
            )}
            {!isLoading &&
              leaveRequests.map((r) => (
                <RequestCard
                  key={r.id}
                  name={employeeLabel(r.employee, r.employeeId)}
                  photoUrl={r.employee?.photoDownloadUrl}
                  tag={r.leaveType?.name}
                  status={r.status}
                  rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                  fields={[
                    { icon: User, label: 'Employee', value: employeeLabel(r.employee, r.employeeId) },
                    { icon: Layers, label: 'Type', value: r.leaveType?.name ?? '—' },
                    { icon: CalendarRange, label: 'Dates', value: `${formatDisplayDate(r.fromDate)} – ${formatDisplayDate(r.toDate)}` },
                    { icon: Clock, label: 'Applied On', value: formatDisplayDateTime(r.createdAt) },
                    {
                        icon: Clock,
                        label: 'Days',
                        value: r.halfDaySession
                          ? `${Number(r.days)} (${r.halfDaySession === 'first_half' ? 'First Half' : 'Second Half'})`
                          : r.days,
                      },
                    { icon: FileText, label: 'Reason', value: r.reason ?? '—' },
                    {
                      icon: Bookmark,
                      label: 'Status',
                      value: (
                        <RequestStatusBadge
                          status={r.status}
                          rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                        />
                      ),
                    },
                    ...(r.status === 'revoked' ? [{ icon: Undo2, label: 'Revert Reason', value: r.revokeReason ?? '—' }] : []),
                    {
                      icon: User,
                      label: 'Managers',
                      value:
                        r.status === 'cancelled' ? (
                          '—'
                        ) : (
                          <ManagerApprovalStatus approvals={r.managerApprovals} decisionMode={r.decisionMode} />
                        ),
                    },
                  ]}
                  canApprove={r.status === 'pending' && hasPermission('leave_request:approve')}
                  canReject={r.status === 'pending' && hasPermission('leave_request:reject')}
                  onApprove={() => handleLeaveApprove(r.id)}
                  onReject={() => setRejectTarget({ tab: 'leave', id: r.id })}
                  onHistory={() => setHistoryTarget({ tab: 'leave', id: r.id })}
                  canRevert={r.status === 'approved' && hasPermission('leave_request:approve')}
                  onRevert={() => setRevertTarget({ tab: 'leave', id: r.id })}
                />
              ))}
          </div>

          <Pagination total={total} limit={LIMIT} offset={offset} onOffsetChange={setOffset} />
        </>
      )}

      {activeTab === 'od' && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {isLoading && <RequestCardSkeleton />}
            {!isLoading && odRequests.length === 0 && (
              <div className="sm:col-span-2 xl:col-span-3">
                <EmptyStateCard icon={FileText} title="No OD requests" description="OD requests will show up here." />
              </div>
            )}
            {!isLoading &&
              odRequests.map((r) => (
                <RequestCard
                  key={r.id}
                  name={employeeLabel(r.employee, r.employeeId)}
                  photoUrl={r.employee?.photoDownloadUrl}
                  tag={r.purpose}
                  status={r.status}
                  rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                  fields={[
                    { icon: User, label: 'Employee', value: employeeLabel(r.employee, r.employeeId) },
                    { icon: CalendarRange, label: 'Dates', value: `${formatDisplayDate(r.fromDate)} – ${formatDisplayDate(r.toDate)}` },
                    { icon: Clock, label: 'Applied On', value: formatDisplayDateTime(r.createdAt) },
                    { icon: FileText, label: 'Purpose', value: r.purpose },
                    { icon: MapPin, label: 'Location', value: r.location ?? '—' },
                    {
                      icon: Bookmark,
                      label: 'Status',
                      value: (
                        <RequestStatusBadge
                          status={r.status}
                          rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                        />
                      ),
                    },
                    ...(r.status === 'revoked' ? [{ icon: Undo2, label: 'Revert Reason', value: r.revokeReason ?? '—' }] : []),
                    {
                      icon: User,
                      label: 'Managers',
                      value:
                        r.status === 'cancelled' ? (
                          '—'
                        ) : (
                          <ManagerApprovalStatus approvals={r.managerApprovals} decisionMode={r.decisionMode} />
                        ),
                    },
                  ]}
                  canApprove={r.status === 'pending' && hasPermission('od_request:approve')}
                  canReject={r.status === 'pending' && hasPermission('od_request:reject')}
                  onApprove={() => handleOdApprove(r.id)}
                  onReject={() => setRejectTarget({ tab: 'od', id: r.id })}
                  onHistory={() => setHistoryTarget({ tab: 'od', id: r.id })}
                  canRevert={r.status === 'approved' && hasPermission('od_request:approve')}
                  onRevert={() => setRevertTarget({ tab: 'od', id: r.id })}
                />
              ))}
          </div>

          <Pagination total={total} limit={LIMIT} offset={offset} onOffsetChange={setOffset} />
        </>
      )}

      {activeTab === 'regularization' && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {isLoading && <RequestCardSkeleton />}
            {!isLoading && regularizations.length === 0 && (
              <div className="sm:col-span-2 xl:col-span-3">
                <EmptyStateCard icon={FileText} title="No regularization requests" description="Regularization requests will show up here." />
              </div>
            )}
            {!isLoading &&
              regularizations.map((r) => (
                <RequestCard
                  key={r.id}
                  name={employeeLabel(r.employee, r.employeeId)}
                  photoUrl={r.employee?.photoDownloadUrl}
                  tag={r.requestedStatus}
                  status={r.status}
                  rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                  fields={[
                    { icon: User, label: 'Employee', value: employeeLabel(r.employee, r.employeeId) },
                    { icon: CalendarRange, label: 'Date', value: formatDisplayDate(r.attendance?.date) },
                    { icon: Clock, label: 'Applied On', value: formatDisplayDateTime(r.createdAt) },
                    { icon: Tag, label: 'Requested Status', value: r.requestedStatus },
                    { icon: Clock, label: 'Requested Time', value: formatRequestedTimes(r) },
                    { icon: FileText, label: 'Reason', value: r.reason },
                    {
                      icon: Bookmark,
                      label: 'Status',
                      value: (
                        <RequestStatusBadge
                          status={r.status}
                          rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                        />
                      ),
                    },
                    ...(r.status === 'revoked' ? [{ icon: Undo2, label: 'Revert Reason', value: r.revokeReason ?? '—' }] : []),
                  ]}
                  canApprove={r.status === 'pending' && hasPermission('attendance_regularization:approve')}
                  canReject={r.status === 'pending' && hasPermission('attendance_regularization:reject')}
                  onApprove={() => setApproveRegularizationTarget(r)}
                  onReject={() => setRejectTarget({ tab: 'regularization', id: r.id })}
                  onHistory={() => setHistoryTarget({ tab: 'regularization', id: r.id })}
                  // Only ones approved after the before-approval snapshot
                  // existed can be put back (previousStatus set).
                  canRevert={
                    r.status === 'approved' && !!r.previousStatus && hasPermission('attendance_regularization:approve')
                  }
                  onRevert={() => setRevertTarget({ tab: 'regularization', id: r.id })}
                />
              ))}
          </div>

          <Pagination total={total} limit={LIMIT} offset={offset} onOffsetChange={setOffset} />
        </>
      )}

      {activeTab === 'compOff' && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {isLoading && <RequestCardSkeleton />}
            {!isLoading && compOffCredits.length === 0 && (
              <div className="sm:col-span-2 xl:col-span-3">
                <EmptyStateCard icon={FileText} title="No comp-off credits" description="Comp-off credits will show up here." />
              </div>
            )}
            {!isLoading &&
              compOffCredits.map((r) => (
                <RequestCard
                  key={r.id}
                  name={employeeLabel(r.employee, r.employeeId)}
                  photoUrl={r.employee?.photoDownloadUrl}
                  status={r.status}
                  rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                  fields={[
                    { icon: User, label: 'Employee', value: employeeLabel(r.employee, r.employeeId) },
                    { icon: CalendarRange, label: 'Earned Date', value: formatDisplayDate(r.earnedDate) },
                    { icon: Clock, label: 'Raised On', value: formatDisplayDateTime(r.createdAt) },
                    { icon: CalendarX, label: 'Expiry Date', value: r.expiryDate ? formatDisplayDate(r.expiryDate) : 'Never' },
                    {
                      icon: Bookmark,
                      label: 'Status',
                      value: (
                        <RequestStatusBadge
                          status={r.status}
                          rejectionReason={r.status === 'revoked' ? r.revokeReason : r.rejectionReason}
                        />
                      ),
                    },
                    ...(r.status === 'revoked' ? [{ icon: Undo2, label: 'Revert Reason', value: r.revokeReason ?? '—' }] : []),
                    ...((r.managerApprovals?.length ?? 0) > 0
                      ? [
                          {
                            icon: User,
                            label: 'Managers',
                            value: <ManagerApprovalStatus approvals={r.managerApprovals} decisionMode={r.decisionMode} />,
                          },
                        ]
                      : []),
                  ]}
                  canApprove={r.status === 'pending_approval' && hasPermission('comp_off:approve')}
                  canReject={r.status === 'pending_approval' && hasPermission('comp_off:reject')}
                  onApprove={() => handleCompOffApprove(r.id)}
                  onReject={() => setRejectTarget({ tab: 'compOff', id: r.id })}
                  onHistory={() => setHistoryTarget({ tab: 'compOff', id: r.id })}
                  canRevert={r.status === 'approved' && hasPermission('comp_off:approve')}
                  onRevert={() => setRevertTarget({ tab: 'compOff', id: r.id })}
                />
              ))}
          </div>

          <Pagination total={total} limit={LIMIT} offset={offset} onOffsetChange={setOffset} />
        </>
      )}

      {rejectTarget && (
        <RejectReasonModal
          title="Reject request"
          onClose={() => setRejectTarget(null)}
          onConfirm={confirmReject}
        />
      )}

      {revertTarget && (
        <RejectReasonModal
          title={
            revertTarget.tab === 'leave'
              ? 'Revert approved leave'
              : revertTarget.tab === 'od'
                ? 'Revert approved OD'
                : revertTarget.tab === 'regularization'
                  ? 'Revert approved regularization'
                  : 'Revert comp-off credit'
          }
          reasonLabel="Reason for reverting"
          placeholder="Let the employee know why this approved request is being reverted"
          confirmLabel="Revert"
          errorMessage="Could not revert this request."
          onClose={() => setRevertTarget(null)}
          onConfirm={confirmRevert}
        />
      )}

      {approveRegularizationTarget && (
        <ApproveRegularizationModal
          regularization={approveRegularizationTarget}
          onClose={() => setApproveRegularizationTarget(null)}
          onConfirm={confirmRegularizationApprove}
        />
      )}

      {historyTarget && (
        <ApprovalHistoryModal
          title="Approval history"
          onClose={() => setHistoryTarget(null)}
          load={loadHistory}
        />
      )}

      {showAssignCompOff && (
        <AssignCompOffModal
          employees={employees}
          onClose={() => setShowAssignCompOff(false)}
          onSaved={load}
        />
      )}
    </div>
  );
}
