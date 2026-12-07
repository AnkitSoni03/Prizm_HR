import { useEffect, useState } from 'react';
import axios from 'axios';
import { Send, CalendarRange, MapPin } from 'lucide-react';
import { RequestCard, RequestCardGrid } from '../../components/ui/RequestCard';
import { Badge } from '../../components/ui/Badge';
import { ManagerApprovalStatus } from '../../components/ManagerApprovalStatus';
import { Select } from '../../components/ui/Select';
import { Input } from '../../components/ui/Input';
import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import { Pagination } from '../../components/ui/Pagination';
import { useConfirm } from '../../context/confirm-context';
import { cancelOdRequest, createOdRequest, listMyOdRequests, type OdRequest } from '../../api/ess/od';
import { formatDisplayDate, formatDisplayDateTime } from '../../utils/dateDisplay';

const LIMIT = 20;

const STATUS_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'danger',
  cancelled: 'neutral',
  revoked: 'danger',
};

function extractError(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err) && typeof err.response?.data?.error === 'string') {
    return err.response.data.error;
  }
  return fallback;
}

function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function MyOdPage() {
  const confirm = useConfirm();
  const [requests, setRequests] = useState<OdRequest[]>([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [fromDate, setFromDate] = useState(formatDate(new Date()));
  const [toDate, setToDate] = useState(formatDate(new Date()));
  const [purpose, setPurpose] = useState('');
  const [location, setLocation] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  async function load() {
    setIsLoading(true);
    setError(null);
    try {
      const result = await listMyOdRequests({ status: statusFilter || undefined, limit: LIMIT, offset });
      setRequests(result.data);
      setTotal(result.pagination.total);
    } catch {
      setError('Could not load your OD requests.');
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, offset]);

  function openModal() {
    setFromDate(formatDate(new Date()));
    setToDate(formatDate(new Date()));
    setPurpose('');
    setLocation('');
    setSubmitError(null);
    setIsModalOpen(true);
  }

  async function handleSubmit() {
    if (!purpose.trim()) return;
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      await createOdRequest({ fromDate, toDate, purpose: purpose.trim(), location: location.trim() || undefined });
      setIsModalOpen(false);
      setOffset(0);
      load();
    } catch (err) {
      setSubmitError(extractError(err, 'Could not submit your OD request. Please try again.'));
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleCancel(id: string) {
    const confirmed = await confirm({
      title: 'Cancel OD request',
      message: 'Cancel this OD request?',
      confirmLabel: 'Cancel Request',
      variant: 'danger',
    });
    if (!confirmed) return;
    await cancelOdRequest(id);
    load();
  }

  return (
    <div>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 sm:mb-3 sm:gap-3">
        <div className="w-full sm:w-48">
          <Select
            id="od-status-filter"
            label="Status"
            value={statusFilter}
            onChange={(event) => {
              setOffset(0);
              setStatusFilter(event.target.value);
            }}
            placeholder="All statuses"
            options={[
              { value: 'pending', label: 'Pending' },
              { value: 'approved', label: 'Approved' },
              { value: 'rejected', label: 'Rejected' },
              { value: 'cancelled', label: 'Cancelled' },
              { value: 'revoked', label: 'Reverted' },
            ]}
          />
        </div>
        <Button onClick={openModal} className="!px-3 !py-1.5 !text-xs sm:!px-4 sm:!py-2 sm:!text-sm">
          Apply for on-duty
        </Button>
      </div>

      {error && <p className="mb-2.5 text-xs text-danger sm:mb-3 sm:text-sm">{error}</p>}

      <RequestCardGrid
        isLoading={isLoading}
        items={requests}
        rowKey={(r) => r.id}
        emptyMessage="You haven't applied for on-duty yet."
        renderCard={(r) => (
          <RequestCard
            icon={Send}
            title={r.purpose}
            status={<Badge tone={STATUS_TONE[r.status]}>{r.status === 'revoked' ? 'reverted' : r.status}</Badge>}
            footer={
              r.status === 'pending' ? (
                <button
                  type="button"
                  onClick={() => handleCancel(r.id)}
                  className="text-xs font-medium text-danger hover:underline"
                >
                  Cancel request
                </button>
              ) : undefined
            }
          >
            <div className="flex items-center gap-1.5 text-sm text-ink">
              <CalendarRange className="h-3.5 w-3.5 shrink-0 text-ink-muted" strokeWidth={1.75} />
              {formatDisplayDate(r.fromDate)} → {formatDisplayDate(r.toDate)}
            </div>
            <div className="text-xs text-ink-muted">Applied on {formatDisplayDateTime(r.createdAt)}</div>
            {r.location && (
              <div className="flex items-center gap-1.5 text-sm text-ink-muted">
                <MapPin className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                {r.location}
              </div>
            )}
            {r.status === 'revoked' && r.revokeReason && (
              <p className="line-clamp-3 text-sm text-danger [overflow-wrap:anywhere]">Reverted: {r.revokeReason}</p>
            )}
            {r.status !== 'cancelled' && (
              <div className="border-t border-border pt-2">
                <ManagerApprovalStatus approvals={r.managerApprovals} decisionMode={r.decisionMode} variant="list" />
              </div>
            )}
          </RequestCard>
        )}
      />
      <Pagination total={total} limit={LIMIT} offset={offset} onOffsetChange={setOffset} />

      {isModalOpen && (
        <Modal title="Apply for on-duty" onClose={() => setIsModalOpen(false)}>
          <div className="space-y-4">
            {/* One column below 400px, side by side above. */}
            <div className="grid grid-cols-1 items-end gap-3 min-[400px]:grid-cols-2">
              <div className="min-w-0">
                <Input
                  id="od-from"
                  type="date"
                  label="From"
                  value={fromDate}
                  onChange={(event) => setFromDate(event.target.value)}
                />
              </div>
              <div className="min-w-0">
                <Input
                  id="od-to"
                  type="date"
                  label="To"
                  value={toDate}
                  onChange={(event) => setToDate(event.target.value)}
                />
              </div>
            </div>
            <Input
              id="od-purpose"
              label="Purpose"
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
              placeholder="Client visit, offsite meeting, etc."
            />
            <Input
              id="od-location"
              label="Location (optional)"
              value={location}
              onChange={(event) => setLocation(event.target.value)}
            />
            {submitError && <p className="text-sm text-danger">{submitError}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setIsModalOpen(false)}>
                Cancel
              </Button>
              <Button onClick={handleSubmit} isLoading={isSubmitting} disabled={!purpose.trim()}>
                Submit request
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
