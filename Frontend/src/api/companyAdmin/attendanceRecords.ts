import { apiClient } from '../client';

export type AttendanceRosterStatus = 'present' | 'absent' | 'half_day' | 'leave' | 'holiday' | 'weekoff' | 'on_duty' | 'not_marked';

// One row per active employee in scope for the selected date — unlike a
// raw attendance-table dump, an employee with no punch that day still shows
// up (status: 'not_marked') instead of silently disappearing, since that's
// exactly who a bulk status correction needs to target. leaveTypeName is
// only set when status is 'leave' — the specific leave type (e.g. "Annual
// Leave") covering that date, resolved server-side from the approved
// LeaveRequest behind it.
export interface AttendanceRosterRow {
  employeeId: string;
  employeeCode: string;
  name: string | null;
  companyId: string;
  companyName: string | null;
  brandId: string | null;
  brandName: string | null;
  photoDownloadUrl: string | null;
  attendanceId: string | null;
  checkIn: string | null;
  checkOut: string | null;
  // Checked in but never checked out within the 12h30m window.
  checkoutMissed: boolean;
  status: AttendanceRosterStatus;
  source: 'qr' | 'od' | 'office_kiosk' | 'face' | null;
  // Which physical kiosk location the punch was taken at — only ever set
  // for source: 'face' rows from a group kiosk account (see
  // Backend's KioskLocation). Null for every other source, and for a face
  // punch recorded before kiosk locations existed.
  kioskLocationName: string | null;
  leaveTypeName: string | null;
  // Backend-computed working hours (utils/workingHours.ts).
  workedMinutes: number | null;
  workedMinutesBasis: 'actual' | 'shift' | null;
}

interface ListResult<T> {
  data: T[];
  pagination: { total: number; limit: number; offset: number };
}

export async function listAttendanceRoster(params: {
  date: string;
  search?: string;
  // Group Admin only: one of their Group's companies. Omitted = every
  // company in the Group. Ignored server-side for company-scoped callers.
  companyId?: string;
  brandId?: string;
  // 'leave' + leaveTypeId filters to one specific leave type; 'leave'
  // alone (no leaveTypeId) is accepted server-side but unused by this UI.
  status?: 'present' | 'absent' | 'half_day' | 'leave';
  leaveTypeId?: string;
  limit?: number;
  offset?: number;
}): Promise<ListResult<AttendanceRosterRow>> {
  const { data } = await apiClient.get<ListResult<AttendanceRosterRow>>('/attendance/roster', { params });
  return data;
}

// One cell of the "Attendance Board" month grid — `code` is the compact
// display string (P/A/HD/H/W/OD, or a leave type's own code, e.g. AL/SHL),
// `category` is the underlying status (drives cell color) or null for a
// day the employee hadn't joined yet / a day still in the future. Both are
// null together — never one without the other.
export interface AttendanceBoardDay {
  day: number;
  code: string | null;
  category: AttendanceRosterStatus | null;
}

export interface AttendanceBoardRow {
  employeeId: string;
  employeeCode: string;
  name: string | null;
  companyId: string;
  companyName: string | null;
  brandId: string | null;
  brandName: string | null;
  days: AttendanceBoardDay[];
}

// Only the leave types that actually appear on this board (this company,
// this month) — not every leave type the app merely knows how to display.
// Lets the "Status Codes" legend skip leave types the company never defined
// or simply didn't use this month.
export interface AttendanceBoardLeaveLegendEntry {
  code: string;
  name: string;
}

export interface AttendanceBoardResult {
  year: number;
  month: number;
  daysInMonth: number;
  rows: AttendanceBoardRow[];
  leaveLegend: AttendanceBoardLeaveLegendEntry[];
}

// Every active employee in scope x every day of one calendar month, in a
// single unpaginated response — the whole point is "all of it on one page".
// Gap-filled server-side the same way listMyAttendanceHistory already is
// (holiday/leave/weekoff/absent), so every past day always has a code.
export async function getAttendanceBoard(
  year: number,
  month: number,
  brandId?: string,
  companyId?: string
): Promise<AttendanceBoardResult> {
  const { data } = await apiClient.get<{ data: AttendanceBoardResult }>('/attendance/board', {
    params: { year, month, brandId, companyId },
  });
  return data.data;
}

// Server-rendered .xlsx of the same month — colored cell-by-cell to match
// the on-screen board (CSV can't carry cell colors). `search` mirrors the
// page's search box so the file holds only the rows currently shown.
export async function getAttendanceBoardXlsx(
  year: number,
  month: number,
  brandId?: string,
  companyId?: string,
  search?: string
): Promise<Blob> {
  const response = await apiClient.get('/attendance/board/export', {
    params: { year, month, brandId, companyId, search: search?.trim() || undefined },
    responseType: 'blob',
  });
  return response.data as Blob;
}

// Every leave-type-scoped status is expressed the same way here: 'leave'
// plus a leaveTypeId, never a bare "on leave" — see attendance.service.js's
// bulkSetAttendanceStatus for why (it needs the id to file a real,
// balance-consuming LeaveRequest, not just paint the attendance row).
export type ManualAttendanceStatus = 'present' | 'half_day' | 'absent' | 'leave';

export interface BulkStatusFailure {
  employeeId: string;
  name: string | null;
  error: string;
}

// Bulk-corrects any number of employees' attendance status for one date in
// a single call — the "employee forgot to mark their attendance" admin
// override. Each employee is applied independently server-side, so one
// employee's failure (e.g. insufficient leave balance) doesn't block the
// rest — check `failures` even on a 200.
export async function bulkUpdateAttendanceStatus(input: {
  employeeIds: string[];
  date: string;
  status: ManualAttendanceStatus;
  leaveTypeId?: string;
  // Only for a half-day leave type (0.5 per use); defaults to first half.
  halfDaySession?: 'first_half' | 'second_half';
}): Promise<{ updated: number; total: number; failures: BulkStatusFailure[] }> {
  const { data } = await apiClient.patch<{ data: { updated: number; total: number; failures: BulkStatusFailure[] } }>(
    '/attendance/bulk-status',
    input
  );
  return data.data;
}

// Signed URL is minted fresh on every call (~15 min TTL, same convention as
// company policy attachments) — never cached beyond the click that asked
// for it.
export async function getAttendanceVideoUrl(
  id: string,
  type: 'checkin' | 'checkout',
  companyId?: string
): Promise<string> {
  const { data } = await apiClient.get<{ data: { url: string } }>(`/attendance/${id}/video-url`, {
    params: { type, companyId },
  });
  return data.data.url;
}
