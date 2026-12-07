export type Employment = "active" | "on_leave" | "resigned"
export const employmentLabels: Record<Employment, string> = { active: "在職", on_leave: "留職停薪", resigned: "離職" }
export const genderLabels: Record<string, string> = { M: "男", F: "女" }

export const statusFilters = [
  { value: "active", label: "在職" },
  { value: "on_leave", label: "留職停薪" },
  { value: "resigned", label: "離職" },
  { value: "all", label: "全部" },
] as const
export type StatusFilter = (typeof statusFilters)[number]["value"]

export type EmployeeUnit = { id: number; name: string; parentId: number | null; depth: number }

/** One list row. The ID number and birth date are only reported as present or missing. */
export type EmployeeSummary = {
  employeeId: number
  employeeNo: string
  name: string
  unitId: number | null
  unit: string | null
  jobTitle: string | null
  jobDuty: string | null
  employmentType: string | null
  employment: Employment
  hireDate: string | null
  resignDate: string | null
  hasNationalId: boolean
  hasBirthDate: boolean
  avatarUrl: string | null
}

export type EmployeeOverview = { viewerId: number; units: EmployeeUnit[]; employees: EmployeeSummary[] }

export type EmployeeRecord = {
  employeeId: number
  employeeNo: string
  name: string
  gender: string | null
  birthDate: string | null
  nationalId: string | null
  unitId: number | null
  unitPath: string | null
  jobTitle: string | null
  jobDuty: string | null
  employmentType: string | null
  employment: Employment
  hireDate: string | null
  resignDate: string | null
  mobilePhone: string | null
  phoneArea: string | null
  phoneNumber: string | null
  phoneExt: string | null
  email: string | null
  addressCity: string | null
  addressDistrict: string | null
  addressDetail: string | null
  attendanceRequired: boolean
  attendanceExceptionReason: string | null
  note: string | null
  avatarUrl: string | null
  lineBoundAt: string | null
  createdAt: string
  updatedAt: string
  /** Current manager assignments only. */
  managerRoles: { unitId: number; unitPath: string; role: ManagerRole }[]
  education: { school: string; major: string | null; highest: boolean }[]
  licenses: EmployeeLicense[]
  punchAccounts: PunchAccount[]
  /** The person's number in the old ZKTime punch software. */
  zkUserId: number | null
}

export type ManagerRole = "head" | "deputy" | "acting"
export const managerRoleLabels: Record<ManagerRole, string> = { head: "主管", deputy: "副主管", acting: "代理主管" }

export type LicenseStatus = "valid" | "expired" | "not_yet_valid" | "validity_unknown"
export const licenseStatusLabels: Record<LicenseStatus, string> = {
  valid: "有效", expired: "已過期", not_yet_valid: "尚未生效", validity_unknown: "效期未登錄",
}
export type EmployeeLicense = {
  name: string
  certificateNo: string | null
  validFrom: string | null
  validTo: string | null
  noExpiry: boolean
  status: LicenseStatus
}

export type PunchAccount = { device: string; deviceUserNo: string; active: boolean }

export type EmployeeError = { status: number; error: string }
export type EmployeeListResult = EmployeeOverview | EmployeeError
export type EmployeeDetailResult = { employee: EmployeeRecord } | EmployeeError
export type EmployeeRequest = { action: "detail"; employeeId: number }
export type EmployeeFilter = { query: string; unitId: number | null; status: StatusFilter }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export function parseEmployeeRequest(value: unknown): EmployeeRequest | undefined {
  if (!record(value) || value.action !== "detail") return
  const id = value.employeeId
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) return
  return { action: "detail", employeeId: id }
}

/** The unit and every unit below it. */
export function unitScope(units: EmployeeUnit[], unitId: number) {
  const scope = new Set([unitId])
  // Units arrive in tree order, so one pass reaches every descendant after its parent.
  for (const unit of units) if (unit.parentId !== null && scope.has(unit.parentId)) scope.add(unit.id)
  return scope
}

/** Each unit's path below the hospital, e.g. 護理部／內外科／病房組. A top-level unit is named alone. */
export function unitLabels(units: EmployeeUnit[]) {
  const byId = new Map(units.map((unit) => [unit.id, unit]))
  const labels = new Map<number, string>()
  for (const unit of units) {
    const names: string[] = []
    for (let current: EmployeeUnit | undefined = unit; current; current = current.parentId === null ? undefined : byId.get(current.parentId)) {
      if (current.parentId !== null || current === unit) names.unshift(current.name)
    }
    labels.set(unit.id, names.join("／"))
  }
  return labels
}

const searchable = (value: string) => value.normalize("NFKC").toLocaleLowerCase("zh-TW").replace(/\s+/g, "")

function matches(person: EmployeeSummary, term: string, scope: Set<number> | undefined) {
  return (!term || searchable(person.name).includes(term) || searchable(person.employeeNo).includes(term))
    && (!scope || (person.unitId !== null && scope.has(person.unitId)))
}

export function filterEmployees(employees: EmployeeSummary[], units: EmployeeUnit[], filter: EmployeeFilter) {
  const term = searchable(filter.query)
  const scope = filter.unitId === null ? undefined : unitScope(units, filter.unitId)
  return employees.filter((person) =>
    matches(person, term, scope) && (filter.status === "all" || person.employment === filter.status))
}

/** How many people each status option would show with the current search and unit. */
export function statusCounts(employees: EmployeeSummary[], units: EmployeeUnit[], filter: Omit<EmployeeFilter, "status">) {
  const term = searchable(filter.query)
  const scope = filter.unitId === null ? undefined : unitScope(units, filter.unitId)
  const found = employees.filter((person) => matches(person, term, scope))
  return Object.fromEntries(statusFilters.map(({ value }) => [value,
    value === "all" ? found.length : found.filter((person) => person.employment === value).length])) as Record<StatusFilter, number>
}

/** LINE serves a 200 × 200 pixel version of the profile picture under /large. */
export const avatarSource = (url: string | null) => url ? `${url}/large` : undefined

export const missingIdentity = (person: Pick<EmployeeSummary, "hasNationalId" | "hasBirthDate">) =>
  [!person.hasNationalId && "身分證號", !person.hasBirthDate && "出生日期"].filter((item): item is string => Boolean(item))

export const employeeDate = (value: string | null) => value ? value.replaceAll("-", "/") : undefined

/** The contact landline. The extension column is the employee's own extension at the hospital, shown apart. */
export function phoneText(phone: Pick<EmployeeRecord, "phoneArea" | "phoneNumber">) {
  if (!phone.phoneNumber) return
  return [phone.phoneArea && `(${phone.phoneArea})`, phone.phoneNumber].filter(Boolean).join(" ")
}

/** The known part of a license's validity; nothing when no date is known and no expiry was not confirmed. */
export function licensePeriod(license: Pick<EmployeeLicense, "validFrom" | "validTo" | "noExpiry">) {
  if (!license.validFrom && !license.validTo && !license.noExpiry) return
  const to = license.noExpiry ? "無期限" : employeeDate(license.validTo) ?? "迄日未填"
  return `${employeeDate(license.validFrom) ?? "起日未填"}–${to}`
}

/** One line per punch device account, or a single line when every device uses the same number. */
export function punchAccountLines(accounts: PunchAccount[]) {
  if (accounts.length > 1 && new Set(accounts.map((account) => account.deviceUserNo)).size === 1) {
    return [`${accounts[0].deviceUserNo}（${accounts.length} 台卡機相同）`]
  }
  return accounts.map((account) => `${account.deviceUserNo}（${account.device}${account.active ? "" : "，已停用"}）`)
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

export function employeeTime(value: string) {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}
