import { useEffect, useState } from 'react';
import { Avatar } from './ui/Avatar';
import { Button } from './ui/Button';
import { Skeleton } from './ui/Skeleton';
import { listLeaveBalanceHistory, type LeaveBalanceLog } from '../api/companyAdmin/leaveBalance';
import { formatDisplayDate, formatDisplayDateTime } from '../utils/dateDisplay';

const PAGE_SIZE = 20;

// Rows written by one Save share the person, the reason and (to within a few
// seconds) the time, so they read as one entry.
function groupBySave(logs: LeaveBalanceLog[]): LeaveBalanceLog[][] {
  const groups: LeaveBalanceLog[][] = [];
  for (const log of logs) {
    const group = groups[groups.length - 1];
    const last = group?.[group.length - 1];
    const sameSave =
      last &&
      last.actorUserId === log.actorUserId &&
      last.reason === log.reason &&
      !group.some((l) => l.leaveBalanceId === log.leaveBalanceId) &&
      Math.abs(new Date(last.createdAt).getTime() - new Date(log.createdAt).getTime()) < 3000;
    if (sameSave) group.push(log);
    else groups.push([log]);
  }
  return groups;
}

function ChangeTable({ log }: { log: LeaveBalanceLog }) {
  const columns = [
    { label: 'Allotted', before: Number(log.previousAllotted), after: Number(log.newAllotted) },
    { label: 'Used', before: Number(log.previousUsed), after: Number(log.newUsed) },
    { label: 'Balance', before: Number(log.previousBalance), after: Number(log.newBalance) },
  ];
  return (
    <div className="px-4 py-3">
      <p className="break-words text-sm font-medium text-ink">{log.leaveTypeName}</p>
      {log.periodStart && (
        <p className="mt-0.5 text-xs tabular-nums text-ink-muted">
          {formatDisplayDate(log.periodStart)} – {log.periodEnd ? formatDisplayDate(log.periodEnd) : 'ongoing'}
        </p>
      )}
      <table className="mt-2 w-full table-fixed text-sm tabular-nums">
        <thead>
          <tr className="text-xs text-ink-muted">
            <th scope="col" className="py-1 text-left font-normal">
              Days
            </th>
            {columns.map((c) => (
              <th key={c.label} scope="col" className="py-1 text-right font-normal">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="text-ink-muted">
            <th scope="row" className="py-1 text-left font-normal">
              Before
            </th>
            {columns.map((c) => (
              <td key={c.label} className="py-1 text-right">
                {c.before}
              </td>
            ))}
          </tr>
          <tr className="text-ink">
            <th scope="row" className="py-1 text-left font-medium">
              After
            </th>
            {columns.map((c) => (
              <td key={c.label} className="py-1 text-right">
                <span className={c.before !== c.after ? '-mr-1.5 rounded-md bg-primary/15 px-1.5 py-0.5 font-semibold dark:bg-primary/60' : ''}>
                  {c.after}
                </span>
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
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
    <section className="space-y-3 pt-3">
      <div>
        <h3 className="text-sm font-semibold text-ink">Change history</h3>
        <p className="mt-0.5 text-xs text-ink-muted">Every manual edit, newest first. Entries can't be changed or deleted.</p>
      </div>
      {logs === null && !error && <Skeleton className="h-32 w-full rounded-xl" />}
      {logs?.length === 0 && (
        <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-ink-muted">
          No manual changes yet. The next edit to these balances will appear here.
        </p>
      )}
      {logs && logs.length > 0 && (
        <ol className="space-y-3">
          {groupBySave(logs).map(([first, ...rest]) => (
            <li key={first.id} className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-start gap-3 bg-page px-4 py-3 dark:bg-muted">
                <Avatar size="md" className="dark:bg-primary dark:text-white" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <p className="min-w-0 break-words text-sm font-semibold text-ink">
                      {first.actorName || first.actorEmail || 'Unknown user'}
                    </p>
                    <time dateTime={first.createdAt} className="text-xs tabular-nums text-ink-muted">
                      {formatDisplayDateTime(first.createdAt)}
                    </time>
                  </div>
                  {first.actorRole && <p className="text-xs text-ink-muted">{first.actorRole}</p>}
                  {first.actorName && first.actorEmail && (
                    <p className="break-all text-xs text-ink-muted">{first.actorEmail}</p>
                  )}
                  {first.reason && <p className="mt-2 break-words text-sm text-ink">Reason: {first.reason}</p>}
                </div>
              </div>
              <div className="divide-y divide-border border-t border-border">
                {[first, ...rest].map((log) => (
                  <ChangeTable key={log.id} log={log} />
                ))}
              </div>
            </li>
          ))}
        </ol>
      )}
      {error && <p className="text-sm text-danger">{error}</p>}
      {logs && logs.length < total && (
        <Button variant="secondary" onClick={loadMore} isLoading={isLoadingMore}>
          Show more
        </Button>
      )}
    </section>
  );
}
