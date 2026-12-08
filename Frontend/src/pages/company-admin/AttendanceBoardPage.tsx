import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, LayoutGrid, Search } from 'lucide-react';
import { Select } from '../../components/ui/Select';
import { Button } from '../../components/ui/Button';
import { EmptyStateCard } from '../../components/EmptyStateCard';
import { Skeleton } from '../../components/ui/Skeleton';
import {
  getAttendanceBoard,
  getAttendanceBoardXlsx,
  type AttendanceBoardDay,
  type AttendanceBoardLeaveLegendEntry,
  type AttendanceBoardRow,
  type AttendanceRosterStatus,
} from '../../api/companyAdmin/attendanceRecords';
import { useAttendanceOrgFilters } from './components/useAttendanceOrgFilters';
import { groupRowsByOrg } from './components/groupRowsByOrg';
import { OrgGroupHeading } from './components/OrgGroupHeading';

const MONTH_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_OPTIONS = MONTH_LABELS.map((label, i) => ({ value: String(i + 1), label }));

const CURRENT_YEAR = new Date().getFullYear();
const YEAR_OPTIONS = [CURRENT_YEAR - 2, CURRENT_YEAR - 1, CURRENT_YEAR, CURRENT_YEAR + 1].map((y) => ({
  value: String(y),
  label: String(y),
}));

// Cell background/text per underlying status category — same success/
// warning/primary/danger token convention as MonthlyAttendanceCalendar.tsx
// and AttendanceRecordsPage.tsx's STATUS_TONE, so a "present" cell here
// reads the same way it does everywhere else in the app.
const CATEGORY_STYLE: Record<AttendanceRosterStatus, string> = {
  present: 'bg-success/15 text-success',
  on_duty: 'bg-success/15 text-success',
  half_day: 'bg-warning/15 text-warning',
  leave: 'bg-primary/10 text-primary',
  absent: 'bg-danger/15 text-danger',
  holiday: 'bg-ink-muted/10 text-ink-muted',
  weekoff: 'bg-page text-ink-muted',
  not_marked: 'text-ink-muted',
};

// Fixed, non-leave codes — always relevant regardless of which leave types
// a company actually defines. The leave codes (AL/SHL/CO/... or a custom
// type's own code) are NOT hardcoded here — they come from the board
// response's own `leaveLegend`, the exact set of leave types that actually
// appear on this board (this company, this month), instead of every leave
// type this app merely knows how to display.
const FIXED_LEGEND: { code: string; label: string; category: AttendanceRosterStatus }[] = [
  { code: 'P', label: 'Present', category: 'present' },
  { code: 'A', label: 'Absent', category: 'absent' },
  { code: 'HD', label: 'Half Day', category: 'half_day' },
  { code: 'OD', label: 'On Duty', category: 'on_duty' },
  { code: 'H', label: 'Holiday', category: 'holiday' },
  { code: 'W', label: 'Weekend / Week Off', category: 'weekoff' },
];

function cellClassName(day: AttendanceBoardDay): string {
  if (!day.category) return 'text-ink-muted/30';
  return CATEGORY_STYLE[day.category] ?? 'text-ink-muted';
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Company Admin/Brand Admin "Attendance Board" — every active employee (row)
// x every day of one calendar month (column) on a single page, each cell a
// compact status code. Reuses the same server-side gap-fill synthesis the
// ESS "My Attendance" calendar already relies on (GET /attendance/board),
// just batched across the whole company/brand instead of one employee.
//
// groupMode (Group Admin): adds a Company filter — "All Companies" shows
// every employee of every company in the Group on one board (and one
// export), each row labeled with its company/brand.
export function AttendanceBoardPage({ groupMode = false }: { groupMode?: boolean }) {
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1); // 1-12
  const [search, setSearch] = useState('');
  const org = useAttendanceOrgFilters(groupMode);
  const { brands, brandFilter, setBrandFilter, companyId, brandId } = org;

  const [rows, setRows] = useState<AttendanceBoardRow[]>([]);
  const [daysInMonth, setDaysInMonth] = useState(31);
  const [leaveLegend, setLeaveLegend] = useState<AttendanceBoardLeaveLegendEntry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsLoading(true);
    setError(null);
    getAttendanceBoard(year, month, brandId, companyId)
      .then((result) => {
        if (cancelled) return;
        setRows(result.rows);
        setDaysInMonth(result.daysInMonth);
        setLeaveLegend(result.leaveLegend);
      })
      .catch(() => {
        if (!cancelled) setError('Could not load the attendance board.');
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [year, month, brandId, companyId]);

  function shiftMonth(delta: number) {
    let m = month + delta;
    let y = year;
    if (m < 1) {
      m = 12;
      y -= 1;
    } else if (m > 12) {
      m = 1;
      y += 1;
    }
    setMonth(m);
    setYear(y);
  }

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        (r.name ?? '').toLowerCase().includes(q) ||
        (r.employeeCode ?? '').toLowerCase().includes(q) ||
        (r.companyName ?? '').toLowerCase().includes(q)
    );
  }, [rows, search]);

  async function handleExport() {
    setIsExporting(true);
    setError(null);
    try {
      const blob = await getAttendanceBoardXlsx(year, month, brandId, companyId, search);
      const scopeLabel = groupMode
        ? (org.companies.find((c) => c.id === companyId)?.name ?? 'all-companies').replace(/[^a-z0-9]+/gi, '-').toLowerCase()
        : null;
      downloadBlob(`attendance-board-${scopeLabel ? `${scopeLabel}-` : ''}${year}-${String(month).padStart(2, '0')}.xlsx`, blob);
    } catch {
      setError('Could not export the attendance board.');
    } finally {
      setIsExporting(false);
    }
  }

  // Group Admin: one Company > Brand section per run of rows (already
  // sorted that way server-side); everyone else gets a single flat section.
  const sections = groupMode
    ? groupRowsByOrg(filteredRows)
    : [{ key: 'all', companyName: null, brandName: null, rows: filteredRows }];

  const dayNumbers = Array.from({ length: daysInMonth }, (_, i) => i + 1);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <button
            type="button"
            aria-label="Previous month"
            onClick={() => shiftMonth(-1)}
            className="rounded-xl border border-border bg-card p-2 text-ink-muted transition-colors hover:border-primary/40 hover:text-primary"
          >
            <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
          </button>
          <div className="w-36">
            <Select
              id="attendance-board-month"
              label="Month"
              value={String(month)}
              onChange={(event) => setMonth(Number(event.target.value))}
              options={MONTH_OPTIONS}
            />
          </div>
          <div className="w-28">
            <Select
              id="attendance-board-year"
              label="Year"
              value={String(year)}
              onChange={(event) => setYear(Number(event.target.value))}
              options={YEAR_OPTIONS}
            />
          </div>
          <button
            type="button"
            aria-label="Next month"
            onClick={() => shiftMonth(1)}
            className="rounded-xl border border-border bg-card p-2 text-ink-muted transition-colors hover:border-primary/40 hover:text-primary"
          >
            <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
          </button>
          {groupMode && (
            <div className="w-48">
              <Select
                id="attendance-board-company"
                label="Company"
                value={org.companyFilter}
                onChange={(event) => org.setCompanyFilter(event.target.value)}
                options={[
                  { value: '', label: 'All Companies' },
                  ...org.companies.map((c) => ({ value: c.id, label: c.name })),
                ]}
              />
            </div>
          )}
          {brands.length > 1 && (
            <div className="w-40">
              <Select
                id="attendance-board-brand"
                label="Brand"
                value={brandFilter}
                onChange={(event) => setBrandFilter(event.target.value)}
                options={[{ value: '', label: 'All Brands' }, ...brands.map((b) => ({ value: b.id, label: b.name }))]}
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-3">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" strokeWidth={1.75} />
            <input
              type="text"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search employee"
              className="w-full rounded-xl border border-border bg-card py-2 pl-9 pr-3 text-sm text-ink placeholder:text-ink-muted transition-all duration-150 hover:border-primary/40 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <Button
            variant="secondary"
            onClick={handleExport}
            disabled={filteredRows.length === 0}
            isLoading={isExporting}
          >
            <Download className="h-4 w-4" strokeWidth={1.75} />
            Export
          </Button>
        </div>
      </div>

      <div className="mb-4 rounded-xl border border-border bg-card p-4 shadow-xs">
        <p className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-ink-muted">Status Codes</p>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {FIXED_LEGEND.map((item) => (
            <span key={item.code} className="flex items-center gap-1.5 text-xs text-ink-muted">
              <span
                className={`flex h-5 min-w-5 items-center justify-center rounded px-1 text-[10px] font-bold ${CATEGORY_STYLE[item.category]}`}
              >
                {item.code}
              </span>
              {item.label}
            </span>
          ))}
          {leaveLegend.map((item) => (
            <span key={item.code} className="flex items-center gap-1.5 text-xs text-ink-muted">
              <span
                className={`flex h-5 min-w-5 items-center justify-center rounded px-1 text-[10px] font-bold ${CATEGORY_STYLE.leave}`}
              >
                {item.code}
              </span>
              {item.name}
            </span>
          ))}
        </div>
      </div>

      {error && <p className="mb-3 text-sm text-danger">{error}</p>}

      {!isLoading && !error && filteredRows.length === 0 && (
        <EmptyStateCard
          icon={LayoutGrid}
          title="No employees found"
          description={search ? 'Try a different search term.' : 'No active employees to show.'}
        />
      )}

      {isLoading && (
        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <Skeleton className="h-4 w-1/3" />
          <div className="mt-4 space-y-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </div>
        </div>
      )}

      {!isLoading && filteredRows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-xs">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-border bg-page">
              <tr>
                <th className="sticky left-0 z-10 whitespace-nowrap bg-page px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-ink-muted">
                  Name
                </th>
                {dayNumbers.map((d) => (
                  <th
                    key={d}
                    className="min-w-9 px-1 py-2.5 text-center text-xs font-semibold text-ink-muted"
                  >
                    {d}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {sections.map((section) => [
                groupMode && (
                  <tr key={`${section.key}-heading`} className="bg-primary-light/40">
                    <td colSpan={daysInMonth + 1} className="px-4 py-2.5">
                      <div className="sticky left-4 inline-block">
                        <OrgGroupHeading
                          companyName={section.companyName}
                          brandName={section.brandName}
                          count={section.rows.length}
                        />
                      </div>
                    </td>
                  </tr>
                ),
                ...section.rows.map((row) => (
                <tr key={row.employeeId}>
                  <td className="sticky left-0 z-10 whitespace-nowrap bg-card px-4 py-2 align-middle">
                    <div className="font-medium text-ink">{row.name ?? '—'}</div>
                    {row.employeeCode?.trim() && <div className="text-xs text-ink-muted">({row.employeeCode})</div>}
                  </td>
                  {row.days.map((day) => (
                    <td key={day.day} className="p-0 text-center align-middle">
                      <div
                        className={`flex h-8 w-full items-center justify-center text-[11px] font-semibold ${cellClassName(day)}`}
                      >
                        {day.code ?? ''}
                      </div>
                    </td>
                  ))}
                </tr>
                )),
              ])}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
