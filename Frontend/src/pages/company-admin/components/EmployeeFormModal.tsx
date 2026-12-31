import { useState, type FormEvent } from 'react';
import axios from 'axios';
import { Modal } from '../../../components/ui/Modal';
import { Input } from '../../../components/ui/Input';
import { Select } from '../../../components/ui/Select';
import { Button } from '../../../components/ui/Button';
import {
  assignEmployeePowers,
  createEmployee,
  setEmployeeManagers,
  updateEmployee,
  uploadEmployeePhoto,
} from '../../../api/companyAdmin/employees';
import { GroupManagerPicker } from '../../../components/ui/GroupManagerPicker';
import { createDepartment, createDesignation } from '../../../api/companyAdmin/org';
import { hasAdminRole } from '../../../routes/roleRedirect';
import { useAuth } from '../../../context/auth-context';
import { useToast } from '../../../context/toast-context';
import { PowerAssignment } from '../../../components/PowerAssignment';
import type { PowerLevelMap } from '../../../api/powers';
import { PhotoUploadField } from '../../../components/ui/PhotoUploadField';
import type { Brand, Department, Designation } from '../../../api/tenancy';
import type { RosterPolicyGroup } from '../../../api/companyAdmin/rosterGroups';
import { INDIAN_STATES } from '../../../utils/indianStates';
import { GENDER_OPTIONS } from '../../../utils/gender';
import { WEEKDAY_LABELS } from '../../../utils/weekdays';
import { ProbationPeriodField } from '../../../components/ProbationPeriodField';
import { RosterQueueFields } from '../../../components/RosterQueueFields';
import { probationEndDate, type ProbationPeriodUnit } from '../../../utils/probation';
import { NO_BRAND_LABEL, NO_BRAND_VALUE, canUseNoBrand, toApiBrandId } from '../../../utils/noBrand';
import { rostersForCompanyLevel } from '../../../utils/rosterOptions';

interface EmployeeFormModalProps {
  brands: Brand[];
  departments: Department[];
  designations: Designation[];
  // Optional — omitted entirely by call sites that don't manage Roster
  // Groups (e.g. Super Admin's employee-creation flow).
  rosterGroups?: RosterPolicyGroup[];
  onClose: () => void;
  onCreated: () => void;
  // Lets the parent's cached lookup lists pick up a department/designation
  // created inline here (via "+ Add new...") without a full refetch, so it's
  // immediately available the next time this or any other form is opened.
  onDepartmentCreated?: (department: Department) => void;
  onDesignationCreated?: (designation: Designation) => void;
}

const EMPLOYMENT_TYPES = [
  { value: 'full_time', label: 'Full-time' },
  { value: 'part_time', label: 'Part-time' },
  { value: 'contract', label: 'Contract' },
  { value: 'probation', label: 'Probation' },
  { value: 'intern', label: 'Intern' },
];

const NEW_OPTION_VALUE = '__new__';

export function EmployeeFormModal({
  brands,
  departments,
  designations,
  rosterGroups = [],
  onClose,
  onCreated,
  onDepartmentCreated,
  onDesignationCreated,
}: EmployeeFormModalProps) {
  const { user, hasPermission } = useAuth();
  const showToast = useToast();
  const usesBrands = user?.companyUsesBrands ?? true;
  // "No Brand" = company-level employee in a Brand-mode company; company-wide
  // callers only (never a Brand Admin / Brand-level power).
  const allowNoBrand = usesBrands && canUseNoBrand(user);
  const canCreateDepartment = hasPermission('department:create');
  const canCreateDesignation = hasPermission('designation:create');
  // Assigning powers is gated on employee:update (same permission the edit
  // modal's own Powers tab uses) — anyone who can already edit an employee
  // can also hand-pick their optional extra capabilities.
  // Same rule as EmployeeDetailModal's Powers tab — see hasAdminRole.
  const canAssignPowers = hasPermission('employee:update') && hasAdminRole(user?.roles);

  const [name, setName] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [brandId, setBrandId] = useState('');
  const isNoBrand = brandId === NO_BRAND_VALUE;
  const [departmentId, setDepartmentId] = useState('');
  const [newDepartmentName, setNewDepartmentName] = useState('');
  const [designationId, setDesignationId] = useState('');
  const [newDesignationTitle, setNewDesignationTitle] = useState('');
  const [managerIds, setManagerIds] = useState<string[]>([]);
  const [hrIds, setHrIds] = useState<string[]>([]);
  const [rosterGroupId, setRosterGroupId] = useState('');
  const [dateOfJoining, setDateOfJoining] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [gender, setGender] = useState<'male' | 'female' | 'other' | ''>('');
  const [employmentType, setEmploymentType] = useState<
    'full_time' | 'part_time' | 'contract' | 'probation' | 'intern'
  >('full_time');
  const [workState, setWorkState] = useState('');
  const [probationPeriodDays, setProbationPeriodDays] = useState('');
  const [probationPeriodUnit, setProbationPeriodUnit] = useState<ProbationPeriodUnit>('days');
  const [nextRosterGroupId, setNextRosterGroupId] = useState('');
  const [yearlyCycleStartMonth, setYearlyCycleStartMonth] = useState('');
  const [weekOffLeaveBlockedDays, setWeekOffLeaveBlockedDays] = useState<number[]>([]);
  const [powerLevels, setPowerLevels] = useState<PowerLevelMap>({});
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Once a Brand is picked, every dependent field below (Department,
  // Designation, Roster Group) narrows down to ONLY that Brand's
  // own records — never a sibling Brand's, and not the company's Shared
  // ones either, matching the same "a specific Brand means only that
  // Brand's own" rule already applied to the Roster picker on the Shift/
  // Holiday/Policy forms. A direct-mode company (usesBrands false) has no
  // Brand dimension at all, so nothing is filtered there. Manager is the
  // exception: it may be anyone in the Group (GroupManagerPicker).
  function ownedByBrand<T extends { brandId: string | null }>(items: T[], forBrandId: string): T[] {
    if (!usesBrands || !forBrandId) return items;
    // "No Brand": only the company's shared records (no Brand of their own).
    if (forBrandId === NO_BRAND_VALUE) return items.filter((item) => !item.brandId);
    return items.filter((item) => item.brandId === forBrandId);
  }

  const availableDepartments = ownedByBrand(departments, brandId);
  const availableDesignations = ownedByBrand(designations, brandId);
  // "No Brand" employees may use any Brand's Roster.
  function rostersForBrand(forBrandId: string) {
    return usesBrands && forBrandId === NO_BRAND_VALUE
      ? rostersForCompanyLevel(rosterGroups, brands)
      : ownedByBrand(rosterGroups, forBrandId);
  }
  const availableRosterGroups = rostersForBrand(brandId);

  // Switching Brand prunes any already-picked Department/Designation/
  // Roster Group that's no longer valid for the new Brand — same
  // "drop what's no longer offered" behavior used elsewhere in this session
  // (see ShiftFormModal.tsx's own Brand-change handler).
  function handleBrandChange(nextBrandId: string) {
    setBrandId(nextBrandId);
    setDepartmentId((prev) =>
      prev === NEW_OPTION_VALUE || ownedByBrand(departments, nextBrandId).some((d) => d.id === prev) ? prev : ''
    );
    setDesignationId((prev) =>
      prev === NEW_OPTION_VALUE || ownedByBrand(designations, nextBrandId).some((d) => d.id === prev) ? prev : ''
    );
    setRosterGroupId((prev) => (rostersForBrand(nextBrandId).some((rg) => rg.id === prev) ? prev : ''));
    setNextRosterGroupId((prev) => (rostersForBrand(nextBrandId).some((rg) => rg.id === prev) ? prev : ''));
  }

  const isPeriodType = employmentType === 'probation' || employmentType === 'intern';

  // Only meaningful for a 0-weekly-off + Week-Off-Leave-enabled Roster — a
  // Roster has at most one Shift, so shifts[0] is the whole picture.
  const selectedShift = rosterGroups.find((rg) => rg.id === rosterGroupId)?.shifts?.[0];
  const showWeekOffBlockField =
    canAssignPowers && !!selectedShift && selectedShift.weeklyOffDays.length === 0 && selectedShift.weekOffLeaveEnabled === true;

  function toggleBlockedDay(day: number) {
    setWeekOffLeaveBlockedDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);
    try {
      // Inline-created here (via "+ Add new…"), a Department/Designation must
      // land in the SAME Brand this employee is being created for — omitting
      // brandId would silently create it company-wide/Shared instead (the
      // backend's own default for a company-wide caller like Company Admin),
      // invisible to that Brand's own Brand Admin. Same brandId the employee
      // itself is about to be created with.
      const newRecordBrandId = usesBrands && !isNoBrand ? brandId : undefined;

      let resolvedDepartmentId = departmentId;
      if (departmentId === NEW_OPTION_VALUE) {
        const department = await createDepartment({ name: newDepartmentName, brandId: newRecordBrandId });
        onDepartmentCreated?.(department);
        resolvedDepartmentId = department.id;
      }

      let resolvedDesignationId = designationId;
      if (designationId === NEW_OPTION_VALUE) {
        const designation = await createDesignation({
          title: newDesignationTitle,
          level: null,
          brandId: newRecordBrandId,
        });
        onDesignationCreated?.(designation);
        resolvedDesignationId = designation.id;
      }

      // The "Manager" field picks one or more managers — the first becomes
      // the primary managerId (unchanged single-select field underneath),
      // any rest are saved as additional managers right after creation. A
      // leave request from this employee needs ALL of them to approve
      // before it finalizes (see leaveRequest.service.js).
      const employee = await createEmployee({
        name,
        employeeCode,
        brandId: usesBrands ? toApiBrandId(brandId) : undefined,
        departmentId: resolvedDepartmentId,
        designationId: resolvedDesignationId || null,
        managerId: managerIds[0] || null,
        hrEmployeeId: hrIds[0] || null,
        rosterGroupId: rosterGroupId || null,
        dateOfJoining,
        dateOfBirth: dateOfBirth || undefined,
        gender: gender || undefined,
        employmentType,
        workState: workState || undefined,
        probationPeriodDays: probationPeriodDays ? Number(probationPeriodDays) : null,
        probationPeriodUnit,
        nextRosterGroupId: isPeriodType ? nextRosterGroupId || null : null,
        yearlyCycleStartMonth: yearlyCycleStartMonth ? Number(yearlyCycleStartMonth) : null,
      });

      // Same non-blocking treatment as powers/photo below — the employee
      // already exists, so a failure here doesn't undo the creation.
      if (managerIds.length > 1) {
        try {
          await setEmployeeManagers(employee.id, managerIds.slice(1));
        } catch {
          showToast(
            `${employee.name ?? employee.employeeCode} was created, but the extra managers could not be saved. You can add them from the employee's details.`
          );
        }
      }

      // Same non-blocking treatment — only sent when the field was actually
      // shown and used (showWeekOffBlockField gates the UI itself).
      if (showWeekOffBlockField && weekOffLeaveBlockedDays.length > 0) {
        try {
          await updateEmployee(employee.id, { weekOffLeaveBlockedDays });
        } catch {
          showToast(
            `${employee.name ?? employee.employeeCode} was created, but the "Can't take leave" days could not be saved. You can set them from the employee's details.`
          );
        }
      }

      // The employee already exists at this point — a failure here is a
      // separate, non-blocking concern (surfaced but not conflated with
      // "employee creation failed"). Powers can always be assigned later
      // from the edit modal.
      if (canAssignPowers && Object.keys(powerLevels).length > 0) {
        try {
          await assignEmployeePowers(employee.id, powerLevels);
        } catch {
          showToast(
            `${employee.name ?? employee.employeeCode} was created, but the selected powers could not be assigned. You can assign them from the employee's details.`
          );
        }
      }

      // Same non-blocking treatment as powers — the photo is optional and
      // can always be added later from the edit modal.
      if (photoFile) {
        try {
          await uploadEmployeePhoto(employee.id, photoFile);
        } catch {
          showToast(
            `${employee.name ?? employee.employeeCode} was created, but the photo could not be uploaded. You can add it from the employee's details.`
          );
        }
      }

      onCreated();
      onClose();
    } catch (err) {
      // Backend messages here are specific (roster-mandatory 422, duplicate
      // employeeCode 409, cross-tenant 400) — surface them directly.
      if (axios.isAxiosError(err) && typeof err.response?.data?.error === 'string') {
        setError(err.response.data.error);
      } else {
        setError('Could not add the employee. Please try again.');
      }
      setIsSubmitting(false);
    }
  }

  return (
    <Modal title="Add Employee" onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-xl border border-danger/20 bg-danger/10 px-3 py-2.5 text-sm text-danger">
            {error}
          </div>
        )}
        <PhotoUploadField previewUrl={null} onSelect={setPhotoFile} />
        <Input
          id="employee-name"
          label="Name"
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Jane Doe"
        />
        <Input
          id="employee-code"
          label="Employee Code"
          required
          value={employeeCode}
          onChange={(event) => setEmployeeCode(event.target.value)}
          placeholder="E001"
        />
        {usesBrands && (
          <Select
            id="employee-brand"
            label="Brand"
            required
            value={brandId}
            onChange={(event) => handleBrandChange(event.target.value)}
            disabled={brands.length === 0 && !allowNoBrand}
            placeholder={brands.length === 0 && !allowNoBrand ? 'No brands available' : 'Select a brand'}
            options={[
              ...brands.map((brand) => ({ value: brand.id, label: brand.name })),
              ...(allowNoBrand ? [{ value: NO_BRAND_VALUE, label: NO_BRAND_LABEL }] : []),
            ]}
          />
        )}
        <div>
          <Select
            id="employee-department"
            label="Department"
            required
            value={departmentId}
            onChange={(event) => setDepartmentId(event.target.value)}
            disabled={availableDepartments.length === 0 && !canCreateDepartment}
            placeholder={
              availableDepartments.length === 0 && !canCreateDepartment
                ? 'Create a department first'
                : 'Select a department'
            }
            options={[
              ...availableDepartments.map((department) => ({ value: department.id, label: department.name })),
              ...(canCreateDepartment ? [{ value: NEW_OPTION_VALUE, label: '+ Add new department…' }] : []),
            ]}
          />
          {departmentId === NEW_OPTION_VALUE && (
            <div className="mt-2">
              <Input
                id="employee-department-new"
                label="New Department Name"
                required
                value={newDepartmentName}
                onChange={(event) => setNewDepartmentName(event.target.value)}
                placeholder="e.g. Customer Support"
              />
            </div>
          )}
        </div>
        <div>
          <Select
            id="employee-designation"
            label="Designation"
            value={designationId}
            onChange={(event) => setDesignationId(event.target.value)}
            placeholder="No designation"
            options={[
              ...availableDesignations.map((designation) => ({ value: designation.id, label: designation.title })),
              ...(canCreateDesignation ? [{ value: NEW_OPTION_VALUE, label: '+ Add new designation…' }] : []),
            ]}
          />
          {designationId === NEW_OPTION_VALUE && (
            <div className="mt-2">
              <Input
                id="employee-designation-new"
                label="New Designation Title"
                required
                value={newDesignationTitle}
                onChange={(event) => setNewDesignationTitle(event.target.value)}
                placeholder="e.g. Support Lead"
              />
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Input
            id="employee-doj"
            label="Date of Joining"
            type="date"
            required
            value={dateOfJoining}
            onChange={(event) => setDateOfJoining(event.target.value)}
          />
          <Select
            id="employee-type"
            label="Employment Type"
            required
            value={employmentType}
            onChange={(event) =>
              setEmploymentType(event.target.value as typeof employmentType)
            }
            options={EMPLOYMENT_TYPES}
          />
          <ProbationPeriodField
            id="employee-probation-days"
            value={probationPeriodDays}
            onChange={setProbationPeriodDays}
            unit={probationPeriodUnit}
            onUnitChange={setProbationPeriodUnit}
            dateOfJoining={dateOfJoining}
            employmentType={employmentType}
          />
          <Input
            id="employee-dob"
            label="Date of Birth (optional)"
            type="date"
            value={dateOfBirth}
            onChange={(event) => setDateOfBirth(event.target.value)}
          />
          <Select
            id="employee-gender"
            label="Gender (optional)"
            value={gender}
            onChange={(event) => setGender(event.target.value as 'male' | 'female' | 'other' | '')}
            placeholder="Not set"
            options={GENDER_OPTIONS}
          />
        </div>
        <p className="-mt-2 text-xs text-ink-muted">
          Used to determine eligibility for gender-restricted leave types (e.g. Maternity/Paternity
          Leave).
        </p>
        <GroupManagerPicker
          id="employee-manager"
          label="Manager"
          selectedIds={managerIds}
          onChange={setManagerIds}
          placeholder="No manager"
          helperText="Pick one or more from any company/brand. All must approve."
        />
        <GroupManagerPicker
          id="employee-hr"
          label="HR (optional)"
          selectedIds={hrIds}
          onChange={setHrIds}
          placeholder="No HR"
          single
          flagNoLogin
          helperText="Name only. This HR accepts or rejects the employee's resignation."
        />
        <Select
          id="employee-roster-group"
          label="Roster Group (optional)"
          value={rosterGroupId}
          onChange={(event) => setRosterGroupId(event.target.value)}
          placeholder="None — company/brand-wide defaults"
          options={availableRosterGroups.map((rg) => ({ value: rg.id, label: rg.name }))}
        />
        <p className="-mt-2 text-xs text-ink-muted">
          Assigns this employee's default shift, region-specific holidays, and leave policy from
          the group in one go.
        </p>
        <RosterQueueFields
          idPrefix="employee"
          rosterGroups={availableRosterGroups}
          currentRosterGroupId={rosterGroupId}
          showNextRoster={isPeriodType}
          nextRosterGroupId={nextRosterGroupId}
          onNextRosterChange={setNextRosterGroupId}
          endDate={probationEndDate(dateOfJoining, probationPeriodDays, probationPeriodUnit)}
          yearlyCycleStartMonth={yearlyCycleStartMonth}
          onYearlyCycleChange={setYearlyCycleStartMonth}
        />
        {showWeekOffBlockField && (
          <div>
            <p className="mb-1.5 text-sm font-medium text-ink">Can't Take Leave On (optional)</p>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_LABELS.map((label, day) => (
                <button
                  key={day}
                  type="button"
                  onClick={() => toggleBlockedDay(day)}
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
              This employee won't be able to apply Week Off Leave on the selected day(s) — any other
              eligible day is unaffected.
            </p>
          </div>
        )}
        <Select
          id="employee-work-state"
          label="Work State"
          value={workState}
          onChange={(event) => setWorkState(event.target.value)}
          placeholder="Not set"
          options={INDIAN_STATES.map((state) => ({ value: state, label: state }))}
        />
        <p className="-mt-2 text-xs text-ink-muted">
          Used for Professional Tax when statutory deductions are enabled.
        </p>
        {canAssignPowers && (
          <div className="border-t border-border pt-4">
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Assign Powers (optional)
            </p>
            <p className="mb-2 text-xs text-ink-muted">
              Hand-pick extra capabilities for this employee, independent of their role.
            </p>
            <PowerAssignment value={powerLevels} onChange={setPowerLevels} employeeHasBrand={!!brandId && !isNoBrand} />
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            isLoading={isSubmitting}
            disabled={
              (availableDepartments.length === 0 && !canCreateDepartment) || (usesBrands && brands.length === 0 && !allowNoBrand)
            }
          >
            Add Employee
          </Button>
        </div>
      </form>
    </Modal>
  );
}
