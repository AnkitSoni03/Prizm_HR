import { useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { Button } from './ui/Button';
import { Skeleton } from './ui/Skeleton';
import { listLeaveBalanceHistory, type LeaveBalanceLog } from '../api/companyAdmin/leaveBalance';
import { formatDisplayDate, formatDisplayDateTime } from '../utils/dateDisplay';

const PAGE_SIZE = 20;

function ValueRow({ label, from, to }: { label: string; from: number | string; to: number | string }) {
  const changed = Number(from) !== Number(to);
  return (
    <tr className={changed ? 'font-medium text-ink' : 'text-ink-muted'}>
      <td className="py-1 pr-3">{label}</td>
      <td className="py-1 pr-3 text-right">{Number(from)}</td>
      <td className="py-1 text-right">{Number(to)}</td>
    </tr>
  );
}

// Manual leave-balance edits of one employee, newest first. Remount (change
// `key`) after a save to reload.
export function LeaveBalanceHistory({ employeeId }: { employeeId: string }) {
  const [logs, setLogs] = useState<LeaveBalanceLog[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listLeaveBalanceHistory({ employeeId, limit: PAGE_SIZE, offset: 0 })
      .then((page) => {
        if (cancelled) return;
        setLogs(page.logs);
        setTotal(page.total);
      })
      .catch(() => {
        if (!cancelled) setError('Could not load change history.');
      });
    return () => {
      cancelled = true;
    };
  }, [employeeId]);

  async function loadMore() {
    if (!logs) return;
    setIsLoadingMore(true);
    setError(null);
    try {
      const page = await listLeaveBalanceHistory({ employeeId, limit: PAGE_SIZE, offset: logs.length });
      const known = new Set(logs.map((l) => l.id));
      setLogs([...logs, ...page.logs.filter((l) => !known.has(l.id))]);
      setTotal(page.total);
    } catch {
      setError('Could not load change history.');
    } finally {
      setIsLoadingMore(false);
    }
  }

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <h3 className="flex items-center gap-2 text-sm font-medium text-ink">
        <History className="h-4 w-4 text-ink-muted" strokeWidth={1.75} />
        Change history
      </h3>
      {logs === null && !error && <Skeleton className="h-20 w-full" />}
      {logs?.length === 0 && <p className="text-sm text-ink-muted">No manual changes recorded yet.</p>}
      {logs?.map((log) => (
        <div key={log.id} className="rounded-xl border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-semibold text-ink">
              {log.leaveTypeName}
              {log.periodStart && (
                <span className="ml-2 text-xs font-normal text-ink-muted">
                  {formatDisplayDate(log.periodStart)} – {log.periodEnd ? formatDisplayDate(log.periodEnd) : 'ongoing'}
                </span>
              )}
            </p>
            <span className="text-xs text-ink-muted">{formatDisplayDateTime(log.createdAt)}</span>
          </div>
          <table className="mt-2 w-full max-w-xs text-sm">
            <thead>
              <tr className="text-xs text-ink-muted">
                <th className="text-left font-medium">Days</th>
                <th className="pr-3 text-right font-medium">Before</th>
                <th className="text-right font-medium">After</th>
              </tr>
            </thead>
            <tbody>
              <ValueRow label="Allotted" from={log.previousAllotted} to={log.newAllotted} />
              <ValueRow label="Used" from={log.previousUsed} to={log.newUsed} />
              <ValueRow label="Balance" from={log.previousBalance} to={log.newBalance} />
            </tbody>
          </table>
          <p className="mt-2 break-words text-sm text-ink">
            By {log.actorName || log.actorEmail || '—'}
            {log.actorRole && ` (${log.actorRole})`}
            {log.actorName && log.actorEmail && <span className="text-ink-muted"> · {log.actorEmail}</span>}
          </p>
          {log.reason && <p className="mt-1 break-words text-sm text-ink-muted">Reason: {log.reason}</p>}
        </div>
      ))}
      {error && <p className="text-sm text-danger">{error}</p>}
      {logs && logs.length < total && (
        <Button variant="secondary" onClick={loadMore} isLoading={isLoadingMore}>
          Show more
        </Button>
      )}
    </section>
  );
}
