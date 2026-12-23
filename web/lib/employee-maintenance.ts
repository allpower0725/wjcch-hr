export type Employment = "active" | "on_leave" | "resigned"
import { trimLeaveText, type AnnualLeaveBalance, type CompLeaveBalance } from "./leave-request"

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

export type EmployeeOption = { id: number; name: string }
/**
 * What a system administrator's form checks manager assignments and punch accounts against: the active punch devices,
 * every head and acting head assignment with its holder, the accounts already given to employees on the active devices,
 * and each account the active devices know, from their user lists or their punches, with the names listed there and
 * the date of its first punch at the hospital.
 */
export type EmployeeAdminOptions = {
  devices: EmployeeOption[]
  managers: {
    id: number; unitId: number; role: "head" | "acting"; start: string | null; end: string | null
    employeeId: number; employeeNo: string; name: string
  }[]
  accounts: { account: string; employeeId: number; employeeNo: string; name: string }[]
  deviceUsers: { account: string; listed: boolean; names: string[]; firstPunch: string | null }[]
}
/**
 * What the form may choose: the active units within the viewer's scope in tree order, and the active job titles, duties,
 * employment types and license types. A system administrator also gets what the manager and punch account checks need.
 */
export type EmployeeOptions = {
  units: EmployeeUnit[]
  jobTitles: EmployeeOption[]
  jobDuties: EmployeeOption[]
  employmentTypes: EmployeeOption[]
  licenseTypes: EmployeeOption[]
  admin?: EmployeeAdminOptions
}

export type EmployeeOverview = {
  viewerId: number
  /** Whether the viewer, as a system administrator, may change existing employee and ID numbers. */
  canEditIdentity: boolean
  units: EmployeeUnit[]
  employees: EmployeeSummary[]
  options: EmployeeOptions
}

export type EmployeeRecord = {
  employeeId: number
  employeeNo: string
  name: string
  gender: string | null
  birthDate: string | null
  nationalId: string | null
  unitId: number | null
  unitPath: string | null
  jobTitleId: number | null
  jobDutyId: number | null
  employmentTypeId: number | null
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
  /** Manager assignments that are current or still to come, earliest first. */
  managerRoles: ManagerTerm[]
  education: { id: number; school: string; major: string | null; highest: boolean }[]
  licenses: EmployeeLicense[]
  punchAccounts: PunchAccount[]
  /** The account every active punch device has for the person; nothing when they have none or different ones. */
  punchAccount: string | null
  /** The latest 50 changes, newest first, and how many there are in all. */
  history: EmployeeChange[]
  historyTotal: number
  /** 特休 as 請假/調班 counts it, from the opening balance set here. */
  annualLeave: AnnualLeaveBalance
  /** 補休 the same way, with the overtime exchanged for it, newest first. */
  compLeave: CompLeaveBalance & { overtime: CompOvertime[] }
}

/** Overtime asked for as 補休 in the system; its hours are credited once it is approved. */
export type CompOvertime = {
  caseId: string
  date: string
  startsAt: string
  endsAt: string
  status: "submitted" | "approved"
  minutes: number | null
}

export type ChangeField = "employeeNo" | "name" | "gender" | "birthDate" | "nationalId" | "unit" | "jobDuty" | "jobTitle"
  | "employmentType" | "employment" | "hireDate" | "resignDate" | "mobilePhone" | "phoneArea" | "phoneNumber" | "phoneExt"
  | "email" | "addressCity" | "addressDistrict" | "addressDetail" | "attendanceRequired" | "attendanceExceptionReason"
  | "note" | "education" | "licenses" | "managerRoles" | "punchAccounts" | "annualLeaveOpening" | "compLeaveOpening"
/**
 * The ID number and birth date are recorded without their values. An education, license or manager row and a punch
 * account are recorded as text, with no before when it was added and no after when it was removed.
 */
export type FieldChange = { field: ChangeField; before?: unknown; after?: unknown; note?: string }
export type EmployeeChange = {
  at: string
  action: "created" | "updated"
  /** Nobody when the change was made in the database directly. */
  actor: { employeeId: number; employeeNo: string; name: string } | null
  changes: FieldChange[]
}

export type ManagerRole = "head" | "deputy" | "acting"
export const managerRoleLabels: Record<ManagerRole, string> = { head: "主管", deputy: "副主管", acting: "代理主管" }
/** The hospital has a head and deputies; every other unit a head and acting heads. */
export const managerRolesFor = (unitId: number): ManagerRole[] => unitId === 1 ? ["head", "deputy"] : ["head", "acting"]
/** A manager assignment and its term; whether the hospital approval settings name it, so it can be ended but not removed. */
export type ManagerTerm = {
  id: number; unitId: number; unitPath: string; role: ManagerRole; start: string | null; end: string | null; inPolicy: boolean
}

export type LicenseStatus = "valid" | "expired" | "not_yet_valid" | "validity_unknown"
export const licenseStatusLabels: Record<LicenseStatus, string> = {
  valid: "有效", expired: "已過期", not_yet_valid: "尚未生效", validity_unknown: "效期未登錄",
}
export type EmployeeLicense = {
  id: number
  licenseTypeId: number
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
export type EmployeeSaveResult = { employee: EmployeeRecord } | EmployeeSaveError

/** An education row; a new one has no id. Only one row may be the highest. */
export type EducationInput = { id: number | null; school: string | null; major: string | null; highest: boolean }
/** A license row; a new one has no id. A license without expiry has no end date. */
export type LicenseInput = {
  id: number | null
  licenseTypeId: number | null
  certificateNo: string | null
  validFrom: string | null
  validTo: string | null
  noExpiry: boolean
}
/** A manager assignment; a new one has no id. A term without a start or an end is open on that side. */
export type ManagerInput = { id: number | null; unitId: number | null; role: ManagerRole | null; start: string | null; end: string | null }
export type EducationPart = "school" | "major" | "highest"
export type LicensePart = "licenseTypeId" | "certificateNo" | "validFrom" | "validTo"
export type ManagerPart = "unitId" | "role" | "start" | "end"
/** Each list holds at most this many rows, and a person at most this many manager assignments. */
export const listLimit = 20
export const managerLimit = 10

/** The form's values, as sent to the database. Empty text is null once normalized. */
export type EmployeeInput = {
  employeeNo: string | null
  name: string | null
  gender: string | null
  birthDate: string | null
  nationalId: string | null
  unitId: number | null
  jobTitleId: number | null
  jobDutyId: number | null
  employmentTypeId: number | null
  employment: Employment | null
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
  /** Saved as listed: rows left out are removed, rows with an id are updated and rows without one are added. */
  education: EducationInput[]
  licenses: LicenseInput[]
  /**
   * Only a system administrator's form sends these, always together: the manager assignments that are current or still
   * to come, saved as listed; and one punch account for every active device, removed there when empty.
   */
  managerRoles?: ManagerInput[]
  punchAccount?: string | null
}
export type EmployeeField = keyof EmployeeInput
type ListField = "education" | "licenses" | "managerRoles"
/** A field, or one part of a list row, such as `education.0.school`. */
export type IssueKey = Exclude<EmployeeField, ListField> | `education.${number}.${EducationPart}`
  | `licenses.${number}.${LicensePart}` | `managerRoles.${number}.${ManagerPart}`
export type EmployeeIssues = Partial<Record<IssueKey, string>>
/** A list row's problem names the list, the row's position from 0 and the part at fault. */
export type EmployeeSaveError = EmployeeError & { field?: EmployeeField; index?: number; part?: string }

const educationParts: readonly string[] = ["school", "major", "highest"] satisfies EducationPart[]
const licenseParts: readonly string[] = ["licenseTypeId", "certificateNo", "validFrom", "validTo"] satisfies LicensePart[]
const managerParts: readonly string[] = ["unitId", "role", "start", "end"] satisfies ManagerPart[]
const listParts: Record<ListField, readonly string[]> = { education: educationParts, licenses: licenseParts, managerRoles: managerParts }

/** Where the form shows a problem from the database; nothing when it belongs to no single field or row. */
export function issueKey(problem: Pick<EmployeeSaveError, "field" | "index" | "part">): IssueKey | undefined {
  const { field, index, part } = problem
  if (field !== "education" && field !== "licenses" && field !== "managerRoles") return field
  if (typeof index !== "number" || typeof part !== "string") return
  if (!listParts[field].includes(part)) return
  return `${field}.${index}.${part}` as IssueKey
}
/** A new employee has no id and no version; an existing one is saved against the version it was read at. */
export type EmployeeSaveRequest = { action: "save"; employeeId: number | null; updatedAt: string | null; employee: EmployeeInput }
export type EmployeeRequest = { action: "detail"; employeeId: number } | EmployeeSaveRequest
export type EmployeeFilter = { query: string; unitId: number | null; status: StatusFilter }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647

const textFields = ["employeeNo", "name", "gender", "birthDate", "nationalId", "employment", "hireDate", "resignDate",
  "mobilePhone", "phoneArea", "phoneNumber", "phoneExt", "email", "addressCity", "addressDistrict", "addressDetail",
  "attendanceExceptionReason", "note"] as const satisfies readonly EmployeeField[]
const idFields = ["unitId", "jobTitleId", "jobDutyId", "employmentTypeId"] as const satisfies readonly EmployeeField[]

const text = (value: unknown): value is string | null => value === null || (typeof value === "string" && value.length <= 2000)
const optionalId = (value: unknown): value is number | null => value === null || positiveId(value)

export function parseEducation(value: unknown): EducationInput | undefined {
  if (!record(value)) return
  const { id, school, major, highest } = value
  if (!optionalId(id) || !text(school) || !text(major) || typeof highest !== "boolean") return
  return { id, school, major, highest }
}

export function parseLicense(value: unknown): LicenseInput | undefined {
  if (!record(value)) return
  const { id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry } = value
  if (!optionalId(id) || !optionalId(licenseTypeId) || !text(certificateNo) || !text(validFrom) || !text(validTo)
    || typeof noExpiry !== "boolean") return
  return { id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }
}

function parseManager(value: unknown): ManagerInput | undefined {
  if (!record(value)) return
  const { id, unitId, role, start, end } = value
  if (!optionalId(id) || !optionalId(unitId) || !text(start) || !text(end)) return
  if (role !== null && !Object.hasOwn(managerRoleLabels, role as string)) return
  return { id, unitId, role: role as ManagerRole | null, start, end }
}

export function parseList<T>(value: unknown, parse: (item: unknown) => T | undefined, limit = listLimit) {
  if (!Array.isArray(value) || value.length > limit) return
  const items = value.map(parse)
  return items.every((item) => item !== undefined) ? items as T[] : undefined
}

const adminFields = ["managerRoles", "punchAccount"] as const satisfies readonly EmployeeField[]

/**
 * Every field with its JSON type; the database checks the values. Text over 2,000 characters is never valid. The
 * administrator's fields come all together or not at all.
 */
function parseEmployeeInput(value: unknown): EmployeeInput | undefined {
  if (!record(value)) return
  for (const key of textFields) if (!text(value[key])) return
  for (const key of idFields) if (!optionalId(value[key])) return
  if (typeof value.attendanceRequired !== "boolean") return
  if (value.employment !== null && !Object.hasOwn(employmentLabels, value.employment as string)) return
  const education = parseList(value.education, parseEducation)
  const licenses = parseList(value.licenses, parseLicense)
  if (!education || !licenses) return
  const sent = adminFields.filter((key) => Object.hasOwn(value, key))
  if (sent.length !== 0 && sent.length !== adminFields.length) return
  const fields = {
    ...Object.fromEntries([...textFields, ...idFields, "attendanceRequired"].map((key) => [key, value[key]])),
    education, licenses,
  } as EmployeeInput
  if (!sent.length) return fields
  const managerRoles = parseList(value.managerRoles, parseManager, managerLimit)
  if (!managerRoles || !text(value.punchAccount)) return
  return { ...fields, managerRoles, punchAccount: value.punchAccount }
}

export function parseEmployeeRequest(value: unknown): EmployeeRequest | undefined {
  if (!record(value)) return
  if (value.action === "detail") return positiveId(value.employeeId) ? { action: "detail", employeeId: value.employeeId } : undefined
  if (value.action !== "save") return
  const { employeeId, updatedAt } = value
  if (employeeId !== null && !positiveId(employeeId)) return
  if (updatedAt !== null && (typeof updatedAt !== "string" || updatedAt.length > 64)) return
  if (employeeId !== null && updatedAt === null) return
  const employee = parseEmployeeInput(value.employee)
  return employee && { action: "save", employeeId, updatedAt, employee }
}

/** Today's date at the hospital, as YYYY-MM-DD. */
export const taipeiToday = (now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(now)

const letterCodes = "ABCDEFGHJKLMNPQRSTUVXYWZIO"

/**
 * Whether an ID number in its stored form passes the ministry's check digit. The first letter counts as its two-digit
 * code (A = 10 … Z = 33, I = 34, O = 35); a letter in second place, as on old resident permits, as that code's last digit.
 */
export function nationalIdValid(value: string) {
  if (!/^[A-Z][A-Z0-9][0-9]{8}$/.test(value)) return false
  const code = letterCodes.indexOf(value[0]) + 10
  const lead = /[0-9]/.test(value[1]) ? Number(value[1]) : (letterCodes.indexOf(value[1]) + 10) % 10
  let total = Math.floor(code / 10) + (code % 10) * 9 + lead * 8 + Number(value[9])
  for (let index = 2; index <= 8; index += 1) total += Number(value[index]) * (9 - index)
  return total % 10 === 0
}

const trimmed = (value: string | null) => value?.trim() || null
// Identity numbers, phones and e-mail are read in their plain form, so full-width input from a Chinese keyboard counts.
const plain = (value: string | null, drop: RegExp) => value?.normalize("NFKC").replace(drop, "") || null

/** The contact fields, which 個人資料 also lets the employee ask to change. */
export type ContactInput = Pick<EmployeeInput, "mobilePhone" | "phoneArea" | "phoneNumber" | "phoneExt" | "email"
  | "addressCity" | "addressDistrict" | "addressDetail">

export function normalizeContact(input: ContactInput): ContactInput {
  return {
    mobilePhone: plain(input.mobilePhone, /[\s-]/g),
    phoneArea: plain(input.phoneArea, /[\s-]/g),
    phoneNumber: plain(input.phoneNumber, /[\s-]/g),
    phoneExt: plain(input.phoneExt, /[\s-]/g),
    email: trimmed(input.email?.normalize("NFKC") ?? null)?.toLowerCase() ?? null,
    addressCity: trimmed(input.addressCity),
    addressDistrict: trimmed(input.addressDistrict),
    addressDetail: trimmed(input.addressDetail),
  }
}

export const normalizeEducation = (rows: EducationInput[]): EducationInput[] => rows.map((item) => ({
  id: item.id, school: trimmed(item.school), major: trimmed(item.major), highest: item.highest,
}))

export const normalizeLicenses = (rows: LicenseInput[]): LicenseInput[] => rows.map((item) => ({
  id: item.id, licenseTypeId: item.licenseTypeId, certificateNo: trimmed(item.certificateNo?.normalize("NFKC") ?? null),
  validFrom: item.validFrom || null, validTo: item.noExpiry ? null : item.validTo || null, noExpiry: item.noExpiry,
}))

/** The values as the database stores them: trimmed, empty as null, and cleared where they no longer apply. */
export function normalizeEmployee(input: EmployeeInput): EmployeeInput {
  const required = input.attendanceRequired
  return {
    employeeNo: plain(input.employeeNo, /\s/g)?.toUpperCase() ?? null,
    name: trimmed(input.name),
    gender: trimmed(input.gender),
    birthDate: input.birthDate || null,
    nationalId: plain(input.nationalId, /\s/g)?.toUpperCase() ?? null,
    unitId: input.unitId,
    jobTitleId: input.jobTitleId,
    jobDutyId: input.jobDutyId,
    employmentTypeId: input.employmentTypeId,
    employment: input.employment,
    hireDate: input.hireDate || null,
    resignDate: input.employment === "resigned" ? input.resignDate || null : null,
    ...normalizeContact(input),
    attendanceRequired: required,
    attendanceExceptionReason: required ? null : trimmed(input.attendanceExceptionReason),
    note: trimmed(input.note),
    education: normalizeEducation(input.education),
    licenses: normalizeLicenses(input.licenses),
    ...(input.managerRoles && {
      managerRoles: input.managerRoles.map(({ id, unitId, role, start, end }) =>
        ({ id, unitId, role, start: start || null, end: end || null })),
      punchAccount: plain(input.punchAccount ?? null, /\s/g),
    }),
  }
}

/** A term in the hospital's date style: 2026/01/01–2026/12/31, 2026/01/01 起, or nothing when it is open on both sides. */
export function managerTerm(term: { start: string | null; end: string | null }) {
  if (term.end) return `${employeeDate(term.start) ?? ""}–${employeeDate(term.end)}`
  return term.start ? `${employeeDate(term.start)} 起` : ""
}

/** Whether two terms share a day; an open side reaches as far as needed. */
const overlaps = (left: Pick<ManagerInput, "start" | "end">, right: Pick<ManagerInput, "start" | "end">) =>
  (!left.start || !right.end || left.start <= right.end) && (!right.start || !left.end || right.start <= left.end)

/** A unit's head and acting heads share one post; deputies only clash with each other. */
const samePost = (left: ManagerRole, right: ManagerRole) => left === right || (left !== "deputy" && right !== "deputy")

const plainName = (value: string) => value.normalize("NFKC").replace(/\s/g, "")

export type PunchAccountNote = { tone: "info" | "warning"; text: string }

/**
 * What the active devices know about a valid punch account: the names on their user lists, or that none lists it, a
 * listed name that is not the employee's, and punches from before the hire date, which may be someone else's.
 */
export function punchAccountNotes(account: string | null, person: { name: string | null; hireDate: string | null },
  admin: EmployeeAdminOptions): PunchAccountNote[] {
  if (!account || !/^[0-9]{1,24}$/.test(account)) return []
  const user = admin.deviceUsers.find((item) => item.account === account)
  const notes: PunchAccountNote[] = []
  if (!user?.listed) notes.push({ tone: "warning", text: "卡機名單沒有這個帳號，請確認卡機上已建立。" })
  else {
    notes.push({ tone: "info", text: `卡機名單：${user.names.join("、") || "未登錄姓名"}` })
    if (person.name && user.names.length && !user.names.some((name) => plainName(name) === plainName(person.name!))) {
      notes.push({ tone: "warning", text: "卡機名單上的姓名與員工姓名不同，請確認是同一人。" })
    }
  }
  if (user?.firstPunch && person.hireDate && user.firstPunch < person.hireDate) {
    notes.push({ tone: "warning", text: `這個帳號在到職日前已有打卡（最早 ${employeeDate(user.firstPunch)}），請確認沒有其他人用過。` })
  }
  return notes
}

/** Characters as the database counts them, so a character outside the basic plane counts once. */
const length = (value: string) => [...value].length

/**
 * The field rules the browser can check, in the form's order, for normalized values. The database checks them again,
 * with duplicates, options that are no longer in use and who may change what. An existing employee number or ID number
 * is checked only when it changes, so values that predate the rules can stay.
 */
export function employeeIssues(input: EmployeeInput, context: {
  creating: boolean
  today: string
  original?: EmployeeInput
  /** The record being edited, so its own assignments that the form replaces do not count as someone else's. */
  employeeId?: number
  admin?: EmployeeAdminOptions
}) {
  const issues: EmployeeIssues = {}
  const changed = (field: EmployeeField) => context.creating || !context.original || input[field] !== context.original[field]
  const { employeeNo, name, birthDate, nationalId, hireDate, resignDate, attendanceExceptionReason, note } = input

  if (changed("employeeNo")) {
    if (!employeeNo) issues.employeeNo = "請輸入員工編號。"
    else if (!/^[A-Z][0-9]{3,9}$/.test(employeeNo)) issues.employeeNo = "員工編號須為 1 個英文大寫字母加 3–9 位數字。"
  }
  if (!name) issues.name = "請輸入姓名。"
  else if (length(name) > 50) issues.name = "姓名最多 50 字。"
  if (!input.gender) issues.gender = "請選擇性別。"
  if (birthDate && (birthDate < "1900-01-01" || birthDate > context.today)) {
    issues.birthDate = "請輸入 1900 年以後、不晚於今天的出生日期。"
  }
  if (changed("nationalId")) {
    if (!nationalId) issues.nationalId = "請輸入身分證號。"
    else if (!nationalIdValid(nationalId)) issues.nationalId = "身分證號格式或檢查碼不正確，請核對證件。"
  }
  if (input.unitId === null) issues.unitId = "請選擇單位。"
  if (input.jobDutyId === null) issues.jobDutyId = "請選擇職務。"
  if (input.jobTitleId === null) issues.jobTitleId = "請選擇職稱。"
  if (input.employmentTypeId === null) issues.employmentTypeId = "請選擇聘用類別。"
  if (!input.employment) issues.employment = "請選擇人事狀態。"
  if (hireDate && hireDate < "1900-01-01") issues.hireDate = "請輸入 1900 年以後的到職日。"
  if (input.employment === "resigned" && !resignDate) issues.resignDate = "離職時請填寫離職日。"
  else if (resignDate && hireDate && resignDate < hireDate) issues.resignDate = "離職日不能早於到職日。"
  contactIssues(input, issues)
  if (!input.attendanceRequired && !attendanceExceptionReason) issues.attendanceExceptionReason = "不需打卡時請填寫原因。"
  else if (attendanceExceptionReason && length(attendanceExceptionReason) > 100) {
    issues.attendanceExceptionReason = "原因最多 100 字。"
  }
  educationIssues(input.education, issues)
  licenseIssues(input.licenses, issues)
  if (input.managerRoles) managerIssues(input.managerRoles, issues, context)
  if (input.punchAccount !== undefined) {
    const account = input.punchAccount
    const holder = account && context.admin?.accounts.find((item) =>
      item.account === account && item.employeeId !== context.employeeId)
    if (account && !/^[0-9]{1,24}$/.test(account)) issues.punchAccount = "打卡帳號須為 1–24 位數字。"
    else if (account && context.admin && !context.admin.devices.length) {
      issues.punchAccount = "目前沒有啟用中的卡機，無法設定打卡帳號。"
    } else if (holder) issues.punchAccount = `打卡帳號 ${account} 已對應到 ${holder.employeeNo} ${holder.name}，請先在該員工的資料中移除。`
  }
  if (note && length(note) > 1000) issues.note = "備註最多 1000 字。"
  return issues
}

/** The contact rules, for normalized values; problems are added to issues, which is returned. */
export function contactIssues(input: ContactInput, issues: EmployeeIssues = {}) {
  const { mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail } = input
  if (mobilePhone && !/^09[0-9]{8}$/.test(mobilePhone)) issues.mobilePhone = "手機須為 09 開頭的 10 位數字。"
  if (phoneArea && !/^0[0-9]{1,3}$/.test(phoneArea)) issues.phoneArea = "區碼須為 0 開頭的 2–4 位數字。"
  if (!phoneNumber && phoneArea) issues.phoneNumber = "請輸入電話號碼。"
  else if (phoneNumber && !/^[0-9]{5,8}$/.test(phoneNumber)) issues.phoneNumber = "電話須為 5–8 位數字。"
  if (phoneExt && !/^[0-9]{1,6}$/.test(phoneExt)) issues.phoneExt = "分機須為 1–6 位數字。"
  if (email && (length(email) > 100 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) issues.email = "請輸入正確的電子郵件。"
  if (addressCity && length(addressCity) > 30) issues.addressCity = "縣市最多 30 字。"
  if (addressDistrict && length(addressDistrict) > 30) issues.addressDistrict = "鄉鎮市區最多 30 字。"
  if (addressDetail && length(addressDetail) > 200) issues.addressDetail = "地址最多 200 字。"
  return issues
}

/** The education rules for normalized rows: each row's own values, duplicates and a single highest. */
export function educationIssues(rows: EducationInput[], issues: EmployeeIssues = {}) {
  rows.forEach((item, index) => {
    const key = (part: EducationPart) => `education.${index}.${part}` as const
    const earlier = rows.slice(0, index)
    if (!item.school) issues[key("school")] = "請輸入學校名稱。"
    else if (length(item.school) > 100) issues[key("school")] = "學校名稱最多 100 字。"
    else if (earlier.some((other) => other.school === item.school && other.major === item.major)) {
      issues[key("school")] = "這筆學歷和前面的重複。"
    }
    if (item.major && length(item.major) > 100) issues[key("major")] = "科系最多 100 字。"
    if (item.highest && earlier.some((other) => other.highest)) issues[key("highest")] = "只能指定一筆最高學歷。"
  })
  return issues
}

/** The license rules for normalized rows: a type, sound dates and no duplicate of an earlier row. */
export function licenseIssues(rows: LicenseInput[], issues: EmployeeIssues = {}) {
  rows.forEach((item, index) => {
    const key = (part: LicensePart) => `licenses.${index}.${part}` as const
    const earlier = rows.slice(0, index)
    if (item.licenseTypeId === null) issues[key("licenseTypeId")] = "請選擇證照種類。"
    else if (earlier.some((other) => other.licenseTypeId === item.licenseTypeId && other.validFrom === item.validFrom
      && other.validTo === item.validTo)) issues[key("licenseTypeId")] = "這張證照和前面的重複。"
    if (item.certificateNo && length(item.certificateNo) > 100) issues[key("certificateNo")] = "證號最多 100 字。"
    if (item.validFrom && item.validFrom < "1900-01-01") issues[key("validFrom")] = "請輸入 1900 年以後的日期。"
    if (item.validTo && item.validTo < "1900-01-01") issues[key("validTo")] = "請輸入 1900 年以後的日期。"
    else if (item.validTo && item.validFrom && item.validTo < item.validFrom) issues[key("validTo")] = "迄日不能早於起日。"
  })
  return issues
}

/**
 * Manager rows as the database checks them: a unit and a role it offers, unless the row already had both; sound dates;
 * no overlap with an earlier row for the same post; and none with someone else's term for a head or acting head. The
 * person's own assignments that are current or still to come are replaced by the form, so they never clash.
 */
function managerIssues(rows: ManagerInput[], issues: EmployeeIssues, context: Parameters<typeof employeeIssues>[1]) {
  const stored = new Map((context.original?.managerRoles ?? []).flatMap((row) => row.id === null ? [] : [[row.id, row] as const]))
  const sent = new Set(rows.flatMap((row) => row.id === null ? [] : [row.id]))
  rows.forEach((item, index) => {
    const key = (part: ManagerPart) => `managerRoles.${index}.${part}` as const
    const before = item.id === null ? undefined : stored.get(item.id)
    if (item.unitId === null) issues[key("unitId")] = "請選擇單位。"
    if (item.role === null) issues[key("role")] = "請選擇角色。"
    else if (item.unitId !== null && !(before?.unitId === item.unitId && before.role === item.role)
      && !managerRolesFor(item.unitId).includes(item.role)) issues[key("role")] = "這個單位不能指定這個角色。"
    if (item.start && item.start < "1900-01-01") issues[key("start")] = "請輸入 1900 年以後的日期。"
    if (item.end && item.end < "1900-01-01") issues[key("end")] = "請輸入 1900 年以後的日期。"
    else if (item.end && item.start && item.end < item.start) issues[key("end")] = "迄日不能早於起日。"
    if (item.unitId === null || item.role === null || issues[key("start")] || issues[key("end")]) return
    const { unitId, role } = item
    if (rows.slice(0, index).some((other) => other.unitId === unitId && other.role && samePost(other.role, role)
      && overlaps(other, item))) {
      issues[key("start")] = "這筆主管職和前面的期間重疊。"
      return
    }
    if (role === "deputy") return
    const clash = context.admin?.managers.find((other) => other.unitId === unitId && !sent.has(other.id)
      && !(other.employeeId === context.employeeId && (!other.end || other.end >= context.today)) && overlaps(other, item))
    if (clash) {
      const term = managerTerm(clash)
      issues[key("start")] = `這段期間已有${managerRoleLabels[clash.role]}：${clash.employeeNo} ${clash.name}${term && `（${term}）`}。請調整這筆的起迄日，或先填寫對方的迄日。`
    }
  })
}

/**
 * A new employee starts active and punching in, with everything else empty. A system administrator's form also holds the
 * manager assignments and punch accounts.
 */
export function blankEmployee(admin = false): EmployeeInput {
  return {
    employeeNo: null, name: null, gender: null, birthDate: null, nationalId: null, unitId: null, jobTitleId: null,
    jobDutyId: null, employmentTypeId: null, employment: "active", hireDate: null, resignDate: null, mobilePhone: null,
    phoneArea: null, phoneNumber: null, phoneExt: null, email: null, addressCity: null, addressDistrict: null,
    addressDetail: null, attendanceRequired: true, attendanceExceptionReason: null, note: null, education: [], licenses: [],
    ...(admin && { managerRoles: [], punchAccount: null }),
  }
}

export function employeeInput(record: EmployeeRecord, admin = false): EmployeeInput {
  const { employeeNo, name, gender, birthDate, nationalId, unitId, jobTitleId, jobDutyId, employmentTypeId, employment,
    hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail,
    attendanceRequired, attendanceExceptionReason, note } = record
  return { employeeNo, name, gender, birthDate, nationalId, unitId, jobTitleId, jobDutyId, employmentTypeId, employment,
    hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail,
    attendanceRequired, attendanceExceptionReason, note,
    education: record.education.map(({ id, school, major, highest }) => ({ id, school, major, highest })),
    licenses: record.licenses.map(({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }) =>
      ({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry })),
    ...(admin && {
      managerRoles: record.managerRoles.map(({ id, unitId, role, start, end }) => ({ id, unitId, role, start, end })),
      punchAccount: record.punchAccount,
    }),
  }
}

export const changeFieldLabels: Record<ChangeField, string> = {
  employeeNo: "員工編號", name: "姓名", gender: "性別", birthDate: "出生日期", nationalId: "身分證號", unit: "單位",
  jobDuty: "職務", jobTitle: "職稱", employmentType: "聘用類別", employment: "人事狀態", hireDate: "到職日",
  resignDate: "離職日", mobilePhone: "手機", phoneArea: "電話區碼", phoneNumber: "電話", phoneExt: "院內分機",
  email: "電子郵件", addressCity: "縣市", addressDistrict: "鄉鎮市區", addressDetail: "地址",
  attendanceRequired: "需打卡", attendanceExceptionReason: "免打卡原因", note: "備註",
  education: "學歷", licenses: "證照", managerRoles: "主管職", punchAccounts: "打卡帳號",
  annualLeaveOpening: "特休起始餘額", compLeaveOpening: "補休起始餘額",
}
const openingFields: readonly ChangeField[] = ["annualLeaveOpening", "compLeaveOpening"]
const rowFields: readonly ChangeField[] = ["education", "licenses", "managerRoles", "punchAccounts"]

function changeValue(field: ChangeField, value: unknown) {
  if (value === null || value === undefined || value === "") return openingFields.includes(field) ? "未設定" : "未填"
  if (field === "employment" && typeof value === "string" && Object.hasOwn(employmentLabels, value)) {
    return employmentLabels[value as Employment]
  }
  if (field === "gender" && typeof value === "string") return genderLabels[value] ?? value
  if (field === "attendanceRequired") return value ? "是" : "否"
  if ((field === "hireDate" || field === "resignDate") && typeof value === "string") return employeeDate(value) ?? value
  return String(value)
}

function changeLine(item: FieldChange) {
  const label = changeFieldLabels[item.field] ?? item.field
  if (!("before" in item) && !("after" in item)) return `${label}：已變更`
  if (rowFields.includes(item.field)) {
    if (item.before == null) return `新增${label}：${String(item.after)}`
    if (item.after == null) return `刪除${label}：${String(item.before)}`
  }
  return `${label}：${changeValue(item.field, item.before)} → ${changeValue(item.field, item.after)}`
}

/**
 * One line per change, e.g. 單位：護理部 → 管理部 or 新增證照：護理師; fields kept without values read 已變更. A new
 * employee's entry starts with 新增員工 and lists the education, licenses, manager assignments and punch account it was
 * created with.
 */
export function changeLines(change: EmployeeChange) {
  // The note given when an opening balance was set follows its line.
  const lines = change.changes.flatMap((item) => openingFields.includes(item.field) && item.note
    ? [changeLine(item), `${changeFieldLabels[item.field]}備註：${item.note}`] : [changeLine(item)])
  return change.action === "created" ? ["新增員工", ...lines] : lines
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

export const openingNoteLimit = 200
/** What the employee page sends to set an opening balance of 特休 or 補休. */
export type OpeningRequest = { employeeId: number; minutes: number; note?: string }

/** What is wrong with the opening 特休 as typed: whole half hours from 0 to 2400, and a note of at most 200 characters. */
export function annualOpeningProblems(hours: number | null, note: string): Partial<Record<"hours" | "note", string>> {
  const problems: Partial<Record<"hours" | "note", string>> = {}
  if (hours === null) problems.hours = "請輸入時數。"
  else if (hours < 0 || hours > 2400 || !Number.isInteger(hours * 2)) problems.hours = "請輸入 0 到 2400 小時、以 0.5 小時為單位的時數。"
  if (length(trimLeaveText(note)) > openingNoteLimit) problems.note = `備註最多 ${openingNoteLimit} 字。`
  return problems
}

/** What is wrong with the opening 補休 as typed: hours and minutes of 5 up to 2400 hours; a part left empty counts as 0. */
export function compOpeningProblem(hours: number | null, minutes: number | null) {
  if (hours === null && minutes === null) return "請輸入時數。"
  const [whole, rest] = [hours ?? 0, minutes ?? 0]
  const right = Number.isInteger(whole) && whole >= 0 && Number.isInteger(rest) && rest >= 0 && rest < 60 && rest % 5 === 0
  return right && whole * 60 + rest <= 2400 * 60 ? undefined : "請輸入 0 到 2400 小時、以 5 分鐘為單位的時數。"
}

/** An opening balance request from the employee page, or null when it is not one; the database checks the values again. */
export function parseOpeningPost(value: unknown): OpeningRequest | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (!Object.keys(body).every((key) => ["employeeId", "minutes", "note"].includes(key))) return null
  const { employeeId, minutes, note } = body
  if (typeof employeeId !== "number" || !Number.isInteger(employeeId) || employeeId < 1 || employeeId > 999_999_999) return null
  if (typeof minutes !== "number" || !Number.isInteger(minutes)) return null
  if (note !== undefined && typeof note !== "string") return null
  const text = note === undefined ? "" : trimLeaveText(note)
  if (length(text) > openingNoteLimit) return null
  return { employeeId, minutes, ...(text && { note: text }) }
}
