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

export type EmployeeOption = { id: number; name: string }
/**
 * What the form may choose: the active units within the viewer's scope in tree order, and the active job titles, duties,
 * employment types and license types.
 */
export type EmployeeOptions = {
  units: EmployeeUnit[]
  jobTitles: EmployeeOption[]
  jobDuties: EmployeeOption[]
  employmentTypes: EmployeeOption[]
  licenseTypes: EmployeeOption[]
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
  /** Current manager assignments only. */
  managerRoles: { unitId: number; unitPath: string; role: ManagerRole }[]
  education: { id: number; school: string; major: string | null; highest: boolean }[]
  licenses: EmployeeLicense[]
  punchAccounts: PunchAccount[]
  /** The person's number in the old ZKTime punch software. */
  zkUserId: number | null
  /** The latest 50 changes, newest first, and how many there are in all. */
  history: EmployeeChange[]
  historyTotal: number
}

export type ChangeField = "employeeNo" | "name" | "gender" | "birthDate" | "nationalId" | "unit" | "jobDuty" | "jobTitle"
  | "employmentType" | "employment" | "hireDate" | "resignDate" | "mobilePhone" | "phoneArea" | "phoneNumber" | "phoneExt"
  | "email" | "addressCity" | "addressDistrict" | "addressDetail" | "attendanceRequired" | "attendanceExceptionReason"
  | "zkUserId" | "note" | "education" | "licenses"
/**
 * The ID number and birth date are recorded without their values. An education or license row is recorded as text, with
 * no before when it was added and no after when it was removed.
 */
export type FieldChange = { field: ChangeField; before?: unknown; after?: unknown }
export type EmployeeChange = {
  at: string
  action: "created" | "updated"
  /** Nobody when the change was made in the database directly. */
  actor: { employeeId: number; employeeNo: string; name: string } | null
  changes: FieldChange[]
}

export type ManagerRole = "head" | "deputy" | "acting"
export const managerRoleLabels: Record<ManagerRole, string> = { head: "主管", deputy: "副主管", acting: "代理主管" }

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
export type EducationPart = "school" | "major" | "highest"
export type LicensePart = "licenseTypeId" | "certificateNo" | "validFrom" | "validTo"
/** Each list holds at most this many rows. */
export const listLimit = 20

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
}
export type EmployeeField = keyof EmployeeInput
type ListField = "education" | "licenses"
/** A field, or one part of a list row, such as `education.0.school`. */
export type IssueKey = Exclude<EmployeeField, ListField> | `education.${number}.${EducationPart}`
  | `licenses.${number}.${LicensePart}`
export type EmployeeIssues = Partial<Record<IssueKey, string>>
/** A list row's problem names the list, the row's position from 0 and the part at fault. */
export type EmployeeSaveError = EmployeeError & { field?: EmployeeField; index?: number; part?: string }

const educationParts: readonly string[] = ["school", "major", "highest"] satisfies EducationPart[]
const licenseParts: readonly string[] = ["licenseTypeId", "certificateNo", "validFrom", "validTo"] satisfies LicensePart[]

/** Where the form shows a problem from the database; nothing when it belongs to no single field or row. */
export function issueKey(problem: Pick<EmployeeSaveError, "field" | "index" | "part">): IssueKey | undefined {
  const { field, index, part } = problem
  if (field !== "education" && field !== "licenses") return field
  if (typeof index !== "number" || typeof part !== "string") return
  if (!(field === "education" ? educationParts : licenseParts).includes(part)) return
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

function parseEducation(value: unknown): EducationInput | undefined {
  if (!record(value)) return
  const { id, school, major, highest } = value
  if (!optionalId(id) || !text(school) || !text(major) || typeof highest !== "boolean") return
  return { id, school, major, highest }
}

function parseLicense(value: unknown): LicenseInput | undefined {
  if (!record(value)) return
  const { id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry } = value
  if (!optionalId(id) || !optionalId(licenseTypeId) || !text(certificateNo) || !text(validFrom) || !text(validTo)
    || typeof noExpiry !== "boolean") return
  return { id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }
}

function parseList<T>(value: unknown, parse: (item: unknown) => T | undefined) {
  if (!Array.isArray(value) || value.length > listLimit) return
  const items = value.map(parse)
  return items.every((item) => item !== undefined) ? items as T[] : undefined
}

/** Every field with its JSON type; the database checks the values. Text over 2,000 characters is never valid. */
function parseEmployeeInput(value: unknown): EmployeeInput | undefined {
  if (!record(value)) return
  for (const key of textFields) if (!text(value[key])) return
  for (const key of idFields) if (!optionalId(value[key])) return
  if (typeof value.attendanceRequired !== "boolean") return
  if (value.employment !== null && !Object.hasOwn(employmentLabels, value.employment as string)) return
  const education = parseList(value.education, parseEducation)
  const licenses = parseList(value.licenses, parseLicense)
  if (!education || !licenses) return
  return {
    ...Object.fromEntries([...textFields, ...idFields, "attendanceRequired"].map((key) => [key, value[key]])),
    education, licenses,
  } as EmployeeInput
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
    mobilePhone: plain(input.mobilePhone, /[\s-]/g),
    phoneArea: plain(input.phoneArea, /[\s-]/g),
    phoneNumber: plain(input.phoneNumber, /[\s-]/g),
    phoneExt: plain(input.phoneExt, /[\s-]/g),
    email: trimmed(input.email?.normalize("NFKC") ?? null)?.toLowerCase() ?? null,
    addressCity: trimmed(input.addressCity),
    addressDistrict: trimmed(input.addressDistrict),
    addressDetail: trimmed(input.addressDetail),
    attendanceRequired: required,
    attendanceExceptionReason: required ? null : trimmed(input.attendanceExceptionReason),
    note: trimmed(input.note),
    education: input.education.map((item) => ({
      id: item.id, school: trimmed(item.school), major: trimmed(item.major), highest: item.highest,
    })),
    licenses: input.licenses.map((item) => ({
      id: item.id, licenseTypeId: item.licenseTypeId, certificateNo: trimmed(item.certificateNo?.normalize("NFKC") ?? null),
      validFrom: item.validFrom || null, validTo: item.noExpiry ? null : item.validTo || null, noExpiry: item.noExpiry,
    })),
  }
}

/** Characters as the database counts them, so a character outside the basic plane counts once. */
const length = (value: string) => [...value].length

/**
 * The field rules the browser can check, in the form's order, for normalized values. The database checks them again,
 * with duplicates, options that are no longer in use and who may change what. An existing employee number or ID number
 * is checked only when it changes, so values that predate the rules can stay.
 */
export function employeeIssues(input: EmployeeInput, context: { creating: boolean; today: string; original?: EmployeeInput }) {
  const issues: EmployeeIssues = {}
  const changed = (field: EmployeeField) => context.creating || !context.original || input[field] !== context.original[field]
  const { employeeNo, name, birthDate, nationalId, hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt,
    email, addressCity, addressDistrict, addressDetail, attendanceExceptionReason, note } = input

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
  if (mobilePhone && !/^09[0-9]{8}$/.test(mobilePhone)) issues.mobilePhone = "手機須為 09 開頭的 10 位數字。"
  if (phoneArea && !/^0[0-9]{1,3}$/.test(phoneArea)) issues.phoneArea = "區碼須為 0 開頭的 2–4 位數字。"
  if (!phoneNumber && phoneArea) issues.phoneNumber = "請輸入電話號碼。"
  else if (phoneNumber && !/^[0-9]{5,8}$/.test(phoneNumber)) issues.phoneNumber = "電話須為 5–8 位數字。"
  if (phoneExt && !/^[0-9]{1,6}$/.test(phoneExt)) issues.phoneExt = "分機須為 1–6 位數字。"
  if (email && (length(email) > 100 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) issues.email = "請輸入正確的電子郵件。"
  if (addressCity && length(addressCity) > 30) issues.addressCity = "縣市最多 30 字。"
  if (addressDistrict && length(addressDistrict) > 30) issues.addressDistrict = "鄉鎮市區最多 30 字。"
  if (addressDetail && length(addressDetail) > 200) issues.addressDetail = "地址最多 200 字。"
  if (!input.attendanceRequired && !attendanceExceptionReason) issues.attendanceExceptionReason = "不需打卡時請填寫原因。"
  else if (attendanceExceptionReason && length(attendanceExceptionReason) > 100) {
    issues.attendanceExceptionReason = "原因最多 100 字。"
  }
  input.education.forEach((item, index) => {
    const key = (part: EducationPart) => `education.${index}.${part}` as const
    const earlier = input.education.slice(0, index)
    if (!item.school) issues[key("school")] = "請輸入學校名稱。"
    else if (length(item.school) > 100) issues[key("school")] = "學校名稱最多 100 字。"
    else if (earlier.some((other) => other.school === item.school && other.major === item.major)) {
      issues[key("school")] = "這筆學歷和前面的重複。"
    }
    if (item.major && length(item.major) > 100) issues[key("major")] = "科系最多 100 字。"
    if (item.highest && earlier.some((other) => other.highest)) issues[key("highest")] = "只能指定一筆最高學歷。"
  })
  input.licenses.forEach((item, index) => {
    const key = (part: LicensePart) => `licenses.${index}.${part}` as const
    const earlier = input.licenses.slice(0, index)
    if (item.licenseTypeId === null) issues[key("licenseTypeId")] = "請選擇證照種類。"
    else if (earlier.some((other) => other.licenseTypeId === item.licenseTypeId && other.validFrom === item.validFrom
      && other.validTo === item.validTo)) issues[key("licenseTypeId")] = "這張證照和前面的重複。"
    if (item.certificateNo && length(item.certificateNo) > 100) issues[key("certificateNo")] = "證號最多 100 字。"
    if (item.validFrom && item.validFrom < "1900-01-01") issues[key("validFrom")] = "請輸入 1900 年以後的日期。"
    if (item.validTo && item.validTo < "1900-01-01") issues[key("validTo")] = "請輸入 1900 年以後的日期。"
    else if (item.validTo && item.validFrom && item.validTo < item.validFrom) issues[key("validTo")] = "迄日不能早於起日。"
  })
  if (note && length(note) > 1000) issues.note = "備註最多 1000 字。"
  return issues
}

/** A new employee starts active and punching in, with everything else empty. */
export function blankEmployee(): EmployeeInput {
  return {
    employeeNo: null, name: null, gender: null, birthDate: null, nationalId: null, unitId: null, jobTitleId: null,
    jobDutyId: null, employmentTypeId: null, employment: "active", hireDate: null, resignDate: null, mobilePhone: null,
    phoneArea: null, phoneNumber: null, phoneExt: null, email: null, addressCity: null, addressDistrict: null,
    addressDetail: null, attendanceRequired: true, attendanceExceptionReason: null, note: null, education: [], licenses: [],
  }
}

export function employeeInput(record: EmployeeRecord): EmployeeInput {
  const { employeeNo, name, gender, birthDate, nationalId, unitId, jobTitleId, jobDutyId, employmentTypeId, employment,
    hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail,
    attendanceRequired, attendanceExceptionReason, note } = record
  return { employeeNo, name, gender, birthDate, nationalId, unitId, jobTitleId, jobDutyId, employmentTypeId, employment,
    hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail,
    attendanceRequired, attendanceExceptionReason, note,
    education: record.education.map(({ id, school, major, highest }) => ({ id, school, major, highest })),
    licenses: record.licenses.map(({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }) =>
      ({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry })),
  }
}

export const changeFieldLabels: Record<ChangeField, string> = {
  employeeNo: "員工編號", name: "姓名", gender: "性別", birthDate: "出生日期", nationalId: "身分證號", unit: "單位",
  jobDuty: "職務", jobTitle: "職稱", employmentType: "聘用類別", employment: "人事狀態", hireDate: "到職日",
  resignDate: "離職日", mobilePhone: "手機", phoneArea: "電話區碼", phoneNumber: "電話", phoneExt: "院內分機",
  email: "電子郵件", addressCity: "縣市", addressDistrict: "鄉鎮市區", addressDetail: "地址",
  attendanceRequired: "需打卡", attendanceExceptionReason: "免打卡原因", zkUserId: "舊打卡編號", note: "備註",
  education: "學歷", licenses: "證照",
}

function changeValue(field: ChangeField, value: unknown) {
  if (value === null || value === undefined || value === "") return "未填"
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
  if (item.field === "education" || item.field === "licenses") {
    if (item.before == null) return `新增${label}：${String(item.after)}`
    if (item.after == null) return `刪除${label}：${String(item.before)}`
  }
  return `${label}：${changeValue(item.field, item.before)} → ${changeValue(item.field, item.after)}`
}

/**
 * One line per change, e.g. 單位：護理部 → 管理部 or 新增證照：護理師; fields kept without values read 已變更. A new
 * employee's entry starts with 新增員工 and lists the education and licenses it was created with.
 */
export function changeLines(change: EmployeeChange) {
  const lines = change.changes.map(changeLine)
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
