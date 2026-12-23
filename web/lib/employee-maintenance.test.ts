import assert from "node:assert/strict"
import test from "node:test"

import { annualOpeningProblems, compOpeningProblem, avatarSource, blankEmployee, changeFieldLabels, changeLines, employeeDate, employeeInput, employeeIssues, filterEmployees, issueKey,
  licensePeriod, managerTerm, missingIdentity, nationalIdValid, normalizeEmployee, parseOpeningPost, parseEmployeeRequest, phoneText,
  punchAccountLines, punchAccountNotes, statusCounts, taipeiToday, unitLabels, unitScope, type EducationInput,
  type EmployeeAdminOptions, type EmployeeInput, type EmployeeRecord, type EmployeeSummary, type EmployeeUnit,
  type IssueKey, type LicenseInput, type ManagerInput } from "./employee-maintenance"

const units: EmployeeUnit[] = [
  { id: 1, name: "烏日澄清醫院", parentId: null, depth: 0 },
  { id: 3, name: "護理部", parentId: 1, depth: 1 },
  { id: 30, name: "內外科", parentId: 3, depth: 2 },
  { id: 31, name: "病房組", parentId: 30, depth: 3 },
  { id: 2, name: "管理部", parentId: 1, depth: 1 },
]

function person(changes: Partial<EmployeeSummary> = {}): EmployeeSummary {
  return {
    employeeId: 1, employeeNo: "P100", name: "王小明", unitId: 31, unit: "病房組", jobTitle: "護理師", jobDuty: null,
    employmentType: "正職", employment: "active", hireDate: "2020-05-06", resignDate: null, hasNationalId: true,
    hasBirthDate: true, avatarUrl: null, ...changes,
  }
}

test("a detail request names one positive employee id", () => {
  assert.deepEqual(parseEmployeeRequest({ action: "detail", employeeId: 7 }), { action: "detail", employeeId: 7 })
  for (const employeeId of [0, -1, 1.5, "7", 2_147_483_648, null, undefined]) {
    assert.equal(parseEmployeeRequest({ action: "detail", employeeId }), undefined)
  }
  assert.equal(parseEmployeeRequest({ action: "list" }), undefined)
  assert.equal(parseEmployeeRequest(null), undefined)
})

test("a unit includes every unit below it", () => {
  assert.deepEqual([...unitScope(units, 3)].sort((a, b) => a - b), [3, 30, 31])
  assert.deepEqual([...unitScope(units, 31)], [31])
  assert.deepEqual([...unitScope(units, 1)].sort((a, b) => a - b), [1, 2, 3, 30, 31])
})

test("unit labels leave out the hospital unless it is the unit itself", () => {
  const labels = unitLabels(units)
  assert.equal(labels.get(1), "烏日澄清醫院")
  assert.equal(labels.get(3), "護理部")
  assert.equal(labels.get(31), "護理部／內外科／病房組")
})

test("the list filters by name or number, unit and employment status", () => {
  const people = [
    person(),
    person({ employeeId: 2, employeeNo: "P200", name: "陳大華", unitId: 2, unit: "管理部" }),
    person({ employeeId: 3, employeeNo: "P300", name: "林 美 玲", employment: "on_leave" }),
    person({ employeeId: 4, employeeNo: "P400", name: "張志強", employment: "resigned", resignDate: "2024-01-01" }),
  ]
  const ids = (filter: Parameters<typeof filterEmployees>[2]) => filterEmployees(people, units, filter).map((p) => p.employeeId)

  assert.deepEqual(ids({ query: "", unitId: null, status: "active" }), [1, 2])
  assert.deepEqual(ids({ query: "", unitId: null, status: "all" }), [1, 2, 3, 4])
  assert.deepEqual(ids({ query: "", unitId: 3, status: "all" }), [1, 3, 4])
  assert.deepEqual(ids({ query: "p２００", unitId: null, status: "all" }), [2])
  assert.deepEqual(ids({ query: "林美", unitId: null, status: "on_leave" }), [3])
  assert.deepEqual(ids({ query: "病房組", unitId: null, status: "all" }), [])
  assert.deepEqual(statusCounts(people, units, { query: "", unitId: 3 }), { active: 1, on_leave: 1, resigned: 1, all: 3 })
})

test("avatars use LINE's 200-pixel picture or none", () => {
  assert.equal(avatarSource("https://profile.line-scdn.net/0hAbc"), "https://profile.line-scdn.net/0hAbc/large")
  assert.equal(avatarSource(null), undefined)
})

test("missing identity data and display values", () => {
  assert.deepEqual(missingIdentity(person({ hasNationalId: false, hasBirthDate: false })), ["身分證號", "出生日期"])
  assert.deepEqual(missingIdentity(person()), [])
  assert.equal(employeeDate("2020-05-06"), "2020/05/06")
  assert.equal(employeeDate(null), undefined)
  // The extension is the employee's own one at the hospital, shown on its own line, never after the home phone.
  assert.equal(phoneText({ phoneArea: "04", phoneNumber: "23300000" }), "(04) 23300000")
  assert.equal(phoneText({ phoneArea: null, phoneNumber: "23300000" }), "23300000")
  assert.equal(phoneText({ phoneArea: "04", phoneNumber: null }), undefined)
})

test("license periods show what is known", () => {
  const license = { validFrom: null, validTo: null, noExpiry: false }
  assert.equal(licensePeriod(license), undefined)
  assert.equal(licensePeriod({ ...license, validFrom: "2020-01-01", validTo: "2021-12-31" }), "2020/01/01–2021/12/31")
  assert.equal(licensePeriod({ ...license, validFrom: "2022-01-01", noExpiry: true }), "2022/01/01–無期限")
  assert.equal(licensePeriod({ ...license, validTo: "2030-06-30" }), "起日未填–2030/06/30")
  assert.equal(licensePeriod({ ...license, validFrom: "2024-02-01" }), "2024/02/01–迄日未填")
})

test("punch accounts shared by every device collapse into one line", () => {
  const first = { device: "卡機甲", deviceUserNo: "0123", active: true }
  assert.deepEqual(punchAccountLines([]), [])
  assert.deepEqual(punchAccountLines([first, { ...first, device: "卡機乙" }]), ["0123（2 台卡機相同）"])
  assert.deepEqual(punchAccountLines([first]), ["0123（卡機甲）"])
  assert.deepEqual(punchAccountLines([first, { device: "卡機乙", deviceUserNo: "0456", active: false }]),
    ["0123（卡機甲）", "0456（卡機乙，已停用）"])
})

const LETTERS = "ABCDEFGHJKLMNPQRSTUVXYWZIO"

/** A synthetic ID number with a valid check digit. */
function idNumber(first = "Z", second = "1", digits = "2345678") {
  const code = LETTERS.indexOf(first) + 10
  const lead = /\d/.test(second) ? Number(second) : (LETTERS.indexOf(second) + 10) % 10
  const total = Math.floor(code / 10) + (code % 10) * 9 + lead * 8
    + [...digits].reduce((sum, digit, index) => sum + Number(digit) * (7 - index), 0)
  return `${first}${second}${digits}${(10 - (total % 10)) % 10}`
}

function input(changes: Partial<EmployeeInput> = {}): EmployeeInput {
  return {
    employeeNo: "T9001", name: "合成員工", gender: "F", birthDate: "1990-01-02", nationalId: idNumber(), unitId: 31,
    jobTitleId: 2, jobDutyId: 3, employmentTypeId: 4, employment: "active", hireDate: "2020-05-06", resignDate: null,
    mobilePhone: null, phoneArea: null, phoneNumber: null, phoneExt: null, email: null, addressCity: null,
    addressDistrict: null, addressDetail: null, attendanceRequired: true, attendanceExceptionReason: null, note: null,
    education: [], licenses: [], ...changes,
  }
}

const school = (name: string | null, changes: Partial<EducationInput> = {}): EducationInput =>
  ({ id: null, school: name, major: null, highest: false, ...changes })
const license = (changes: Partial<LicenseInput> = {}): LicenseInput =>
  ({ id: null, licenseTypeId: 5, certificateNo: null, validFrom: null, validTo: null, noExpiry: false, ...changes })

const creating = { creating: true, today: "2026-12-08" }

test("ID numbers need the ministry's check digit", () => {
  assert.equal(nationalIdValid("A123456789"), true)
  assert.equal(nationalIdValid("A123456788"), false)
  assert.equal(nationalIdValid(idNumber("A", "C")), true)
  assert.equal(nationalIdValid(idNumber("O", "8")), true)
  for (const value of ["a123456789", "A12345678", "1234567890", "", "AB12345678X"]) assert.equal(nationalIdValid(value), false, value)
})

test("Taipei's date decides today", () => {
  assert.equal(taipeiToday(new Date("2026-12-07T16:30:00Z")), "2026-12-08")
  assert.equal(taipeiToday(new Date("2026-12-07T15:30:00Z")), "2026-12-07")
})

test("values are trimmed, plain and cleared when they no longer apply", () => {
  const wide = (text: string) => [...text].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("")
  assert.deepEqual(normalizeEmployee(input({
    employeeNo: ` ${wide("t9001")} `, name: "  王小明  ", gender: "", nationalId: " a123456789 ", email: " Some@Example.TEST ",
    mobilePhone: "0912-345 678", phoneArea: " 04 ", phoneNumber: wide("23300000"), phoneExt: " 12 3 ", addressCity: "　臺中市　",
    note: "  \n ", resignDate: "2024-01-01", attendanceExceptionReason: "外派",
  })), input({
    employeeNo: "T9001", name: "王小明", gender: null, nationalId: "A123456789", email: "some@example.test",
    mobilePhone: "0912345678", phoneArea: "04", phoneNumber: "23300000", phoneExt: "123", addressCity: "臺中市",
  }))
  const resigned = normalizeEmployee(input({ employment: "resigned", resignDate: "2024-01-31", attendanceRequired: false,
    attendanceExceptionReason: " 外派 " }))
  assert.equal(resigned.resignDate, "2024-01-31")
  assert.equal(resigned.attendanceExceptionReason, "外派")
  // Rows keep their place, even blank ones, so a problem points at the row someone sees.
  const lists = normalizeEmployee(input({
    education: [school(" 合成大學 ", { id: 4, major: " ", highest: true }), school("  ")],
    licenses: [license({ certificateNo: " ＡＢ－１２３ ", validFrom: "", validTo: "2030-01-01", noExpiry: true })],
  }))
  assert.deepEqual(lists.education, [school("合成大學", { id: 4, highest: true }), school(null)])
  assert.deepEqual(lists.licenses, [license({ certificateNo: "AB-123", noExpiry: true })])
})

test("each field follows the rules the database checks", () => {
  const issue = (changes: Partial<EmployeeInput>, context = creating) => employeeIssues(normalizeEmployee(input(changes)), context)
  assert.deepEqual(issue({}), {})
  const cases: [Partial<EmployeeInput>, IssueKey, string][] = [
    [{ employeeNo: " " }, "employeeNo", "請輸入員工編號。"],
    [{ employeeNo: "AB123" }, "employeeNo", "員工編號須為 1 個英文大寫字母加 3–9 位數字。"],
    [{ name: "" }, "name", "請輸入姓名。"],
    [{ name: "名".repeat(51) }, "name", "姓名最多 50 字。"],
    [{ gender: null }, "gender", "請選擇性別。"],
    [{ gender: " " }, "gender", "請選擇性別。"],
    [{ birthDate: "2026-12-09" }, "birthDate", "請輸入 1900 年以後、不晚於今天的出生日期。"],
    [{ birthDate: "1899-12-31" }, "birthDate", "請輸入 1900 年以後、不晚於今天的出生日期。"],
    [{ nationalId: null }, "nationalId", "請輸入身分證號。"],
    [{ nationalId: "A123456788" }, "nationalId", "身分證號格式或檢查碼不正確，請核對證件。"],
    [{ unitId: null }, "unitId", "請選擇單位。"],
    [{ jobDutyId: null }, "jobDutyId", "請選擇職務。"],
    [{ jobTitleId: null }, "jobTitleId", "請選擇職稱。"],
    [{ employmentTypeId: null }, "employmentTypeId", "請選擇聘用類別。"],
    [{ employment: null }, "employment", "請選擇人事狀態。"],
    [{ hireDate: "1899-01-01" }, "hireDate", "請輸入 1900 年以後的到職日。"],
    [{ employment: "resigned" }, "resignDate", "離職時請填寫離職日。"],
    [{ employment: "resigned", resignDate: "2020-05-05" }, "resignDate", "離職日不能早於到職日。"],
    [{ mobilePhone: "0812345678" }, "mobilePhone", "手機須為 09 開頭的 10 位數字。"],
    [{ phoneArea: "4", phoneNumber: "23300000" }, "phoneArea", "區碼須為 0 開頭的 2–4 位數字。"],
    [{ phoneNumber: "1234" }, "phoneNumber", "電話須為 5–8 位數字。"],
    [{ phoneArea: "04" }, "phoneNumber", "請輸入電話號碼。"],
    [{ phoneExt: "12a" }, "phoneExt", "分機須為 1–6 位數字。"],
    [{ email: "nobody" }, "email", "請輸入正確的電子郵件。"],
    [{ email: `${"a".repeat(95)}@x.test` }, "email", "請輸入正確的電子郵件。"],
    [{ addressCity: "市".repeat(31) }, "addressCity", "縣市最多 30 字。"],
    [{ addressDistrict: "區".repeat(31) }, "addressDistrict", "鄉鎮市區最多 30 字。"],
    [{ addressDetail: "路".repeat(201) }, "addressDetail", "地址最多 200 字。"],
    [{ attendanceRequired: false }, "attendanceExceptionReason", "不需打卡時請填寫原因。"],
    [{ attendanceRequired: false, attendanceExceptionReason: "因".repeat(101) }, "attendanceExceptionReason", "原因最多 100 字。"],
    [{ note: "註".repeat(1001) }, "note", "備註最多 1000 字。"],
    [{ education: [school(" ")] }, "education.0.school", "請輸入學校名稱。"],
    [{ education: [school("校".repeat(101))] }, "education.0.school", "學校名稱最多 100 字。"],
    [{ education: [school("合成大學", { major: "系".repeat(101) })] }, "education.0.major", "科系最多 100 字。"],
    [{ education: [school("合成大學"), school(" 合成大學 ", { major: " " })] }, "education.1.school", "這筆學歷和前面的重複。"],
    [{ education: [school("甲", { highest: true }), school("乙", { highest: true })] }, "education.1.highest",
      "只能指定一筆最高學歷。"],
    [{ licenses: [license({ licenseTypeId: null })] }, "licenses.0.licenseTypeId", "請選擇證照種類。"],
    [{ licenses: [license({ certificateNo: "號".repeat(101) })] }, "licenses.0.certificateNo", "證號最多 100 字。"],
    [{ licenses: [license({ validFrom: "1899-12-31" })] }, "licenses.0.validFrom", "請輸入 1900 年以後的日期。"],
    [{ licenses: [license({ validTo: "1899-12-31" })] }, "licenses.0.validTo", "請輸入 1900 年以後的日期。"],
    [{ licenses: [license({ validFrom: "2024-01-02", validTo: "2024-01-01" })] }, "licenses.0.validTo", "迄日不能早於起日。"],
    [{ licenses: [license({ certificateNo: "A-1" }), license({ certificateNo: "A-2" })] }, "licenses.1.licenseTypeId",
      "這張證照和前面的重複。"],
  ]
  for (const [changes, field, message] of cases) assert.deepEqual(issue(changes), { [field]: message }, JSON.stringify(changes))
  // Characters outside the basic plane count once, like the database counts them.
  assert.deepEqual(issue({ name: "𠀋".repeat(50) }), {})
  // Several problems are reported together.
  assert.deepEqual(Object.keys(issue({ name: "", unitId: null })), ["name", "unitId"])
  // A license without expiry has no end date to check, and other rows of the same type are fine.
  assert.deepEqual(issue({ licenses: [license({ validFrom: "2024-01-02", validTo: "2024-01-01", noExpiry: true })] }), {})
  assert.deepEqual(issue({ licenses: [license({ validFrom: "2020-01-01" }), license({ validFrom: "2024-01-01" })] }), {})
})

test("a problem from the database lands on its field or row", () => {
  assert.equal(issueKey({ field: "email" }), "email")
  assert.equal(issueKey({ field: "education", index: 2, part: "major" }), "education.2.major")
  assert.equal(issueKey({ field: "licenses", index: 0, part: "validTo" }), "licenses.0.validTo")
  assert.equal(issueKey({ field: "licenses" }), undefined)
  assert.equal(issueKey({ field: "education", index: 0, part: "validTo" }), undefined)
  assert.equal(issueKey({}), undefined)
})

test("stored identity values that predate the rules can stay", () => {
  const original = normalizeEmployee(input({ employeeNo: "EM12AB", nationalId: null }))
  const editing = { creating: false, today: "2026-12-08", original }
  assert.deepEqual(employeeIssues(original, editing), {})
  assert.deepEqual(employeeIssues({ ...original, employeeNo: "EM12AC" }, editing),
    { employeeNo: "員工編號須為 1 個英文大寫字母加 3–9 位數字。" })
  assert.deepEqual(employeeIssues({ ...original, nationalId: "A123" }, editing),
    { nationalId: "身分證號格式或檢查碼不正確，請核對證件。" })
})

test("a save request carries every field with its type", () => {
  const save = { action: "save", employeeId: null, updatedAt: null, employee: input() }
  assert.deepEqual(parseEmployeeRequest(save), save)
  const full = { ...save, employee: input({ education: [school("甲", { id: 3, highest: true })], licenses: [license({ id: 9 })] }) }
  assert.deepEqual(parseEmployeeRequest(full), full)
  const update = { ...save, employeeId: 7, updatedAt: "2026-12-08T10:00:00.123456+08:00" }
  assert.deepEqual(parseEmployeeRequest(update), update)
  const { note: _, ...missing } = input()
  for (const request of [
    { ...save, employeeId: 7 }, { ...save, employeeId: 0 }, { ...save, employeeId: "7", updatedAt: "x" },
    { ...save, updatedAt: 5 }, { ...save, employee: missing }, { ...save, employee: { ...input(), unitId: "31" } },
    { ...save, employee: { ...input(), unitId: 1.5 } }, { ...save, employee: { ...input(), attendanceRequired: null } },
    { ...save, employee: { ...input(), name: 7 } }, { ...save, employee: { ...input(), note: "註".repeat(2001) } },
    { ...save, employee: null }, { ...update, updatedAt: "x".repeat(65) },
    { ...save, employee: { ...input(), education: undefined } }, { ...save, employee: { ...input(), licenses: {} } },
    { ...save, employee: { ...input(), education: [{ ...school("甲"), highest: null }] } },
    { ...save, employee: { ...input(), education: [{ ...school("甲"), id: "4" }] } },
    { ...save, employee: { ...input(), education: Array.from({ length: 21 }, (_, n) => school(`校${n}`)) } },
    { ...save, employee: { ...input(), licenses: [{ ...license(), licenseTypeId: 1.5 }] } },
    { ...save, employee: { ...input(), licenses: [{ ...license(), noExpiry: undefined }] } },
  ]) assert.equal(parseEmployeeRequest(request), undefined, JSON.stringify(request).slice(0, 120))
})

test("a record turns into the form's values", () => {
  const blank = blankEmployee()
  assert.equal(blank.employment, "active")
  assert.equal(blank.attendanceRequired, true)
  assert.equal(blank.employeeNo, null)
  assert.deepEqual([blank.education, blank.licenses], [[], []])

  const values = input({ education: [school("甲", { id: 3, highest: true })],
    licenses: [license({ id: 9, certificateNo: "A-1", validFrom: "2020-01-01", noExpiry: true })] })
  const stored = {
    ...values, employeeId: 7, unitPath: "護理部", jobTitle: null, jobDuty: null, employmentType: null, avatarUrl: null,
    lineBoundAt: null, createdAt: "2026-12-08T10:00:00+08:00", updatedAt: "2026-12-08T10:00:00+08:00", managerRoles: [],
    education: [{ id: 3, school: "甲", major: null, highest: true }],
    licenses: [{ id: 9, licenseTypeId: 5, name: "護理師", certificateNo: "A-1", validFrom: "2020-01-01", validTo: null,
      noExpiry: true, status: "valid" }],
    punchAccounts: [], history: [], historyTotal: 0,
    compLeave: { set: false, openingMinutes: 0, isTest: false, setAt: null, earnedMinutes: 0, balanceMinutes: 0, pendingMinutes: 0,
      plannedMinutes: 0, availableMinutes: 0, nextExpiry: null, expiredMinutes: 0, overtime: [] },
    annualLeave: { set: false, openingMinutes: null, setAt: null, balanceMinutes: null, pendingMinutes: 0, plannedMinutes: 0, availableMinutes: null,
      nextGrant: null, hireDate: null },
  } as EmployeeRecord
  assert.deepEqual(employeeInput(stored), values)
})

test("history lines name each change in words", () => {
  const actor = { employeeId: 1, employeeNo: "P001", name: "院長" }
  assert.deepEqual(changeLines({ at: "2026-12-08T10:00:00+08:00", action: "created", actor, changes: [] }), ["新增員工"])
  assert.deepEqual(changeLines({ at: "2026-12-08T10:00:00+08:00", action: "created", actor, changes: [
    { field: "education", before: null, after: "合成大學（最高學歷）" },
  ] }), ["新增員工", "新增學歷：合成大學（最高學歷）"])
  assert.deepEqual(changeLines({ at: "2026-12-08T10:00:00+08:00", action: "updated", actor, changes: [
    { field: "licenses", before: "護理師 證號 A-1", after: null },
    { field: "licenses", before: "護理師", after: "護理師 證號 A-2" },
    { field: "education", before: null, after: "合成高中" },
  ] }), ["刪除證照：護理師 證號 A-1", "證照：護理師 → 護理師 證號 A-2", "新增學歷：合成高中"])
  assert.deepEqual(changeLines({ at: "2026-12-08T10:00:00+08:00", action: "updated", actor: null, changes: [
    { field: "unit", before: "護理部／病房組", after: "管理部" },
    { field: "nationalId" },
    { field: "birthDate" },
    { field: "employment", before: "active", after: "resigned" },
    { field: "resignDate", before: null, after: "2026-12-31" },
    { field: "gender", before: "M", after: null },
    { field: "attendanceRequired", before: true, after: false },
  ] }), [
    "單位：護理部／病房組 → 管理部",
    "身分證號：已變更",
    "出生日期：已變更",
    "人事狀態：在職 → 離職",
    "離職日：未填 → 2026/12/31",
    "性別：男 → 未填",
    "需打卡：是 → 否",
  ])
})

const term = (changes: Partial<ManagerInput> = {}): ManagerInput =>
  ({ id: null, unitId: 31, role: "head", start: "2026-12-01", end: null, ...changes })
const managed = (changes: Partial<EmployeeInput> = {}) =>
  input({ managerRoles: [], punchAccount: null, ...changes })
const adminOptions: EmployeeAdminOptions = {
  devices: [{ id: 1, name: "合成卡機甲" }, { id: 2, name: "合成卡機乙" }],
  managers: [
    { id: 50, unitId: 30, role: "head", start: "2020-01-01", end: "2026-11-30", employeeId: 8, employeeNo: "T9008", name: "前任主管" },
    { id: 51, unitId: 2, role: "acting", start: null, end: null, employeeId: 9, employeeNo: "T9009", name: "代理人員" },
    { id: 52, unitId: 3, role: "head", start: "2024-01-01", end: null, employeeId: 7, employeeNo: "T9001", name: "合成員工" },
  ],
  accounts: [{ account: "9239", employeeId: 9, employeeNo: "T9009", name: "代理人員" },
    { account: "9100", employeeId: 7, employeeNo: "T9001", name: "合成員工" }],
  deviceUsers: [
    { account: "9262", listed: true, names: ["合成 員工"], firstPunch: "2026-12-01" },
    { account: "9263", listed: true, names: ["別人"], firstPunch: "2019-03-04" },
    { account: "9264", listed: false, names: [], firstPunch: "2026-12-05" },
  ],
}

test("an administrator's save carries manager rows and the punch account together", () => {
  const save = { action: "save", employeeId: null, updatedAt: null,
    employee: managed({ managerRoles: [term(), term({ id: 4, unitId: 1, role: "deputy", start: null })], punchAccount: "9262" }) }
  assert.deepEqual(parseEmployeeRequest(save), save)
  // An old ZKTime number that an earlier page still sends is left out.
  assert.deepEqual(parseEmployeeRequest({ ...save, employee: { ...save.employee, zkUserId: "208" } }), save)
  const { punchAccount: _, ...partial } = managed()
  for (const employee of [
    partial, managed({ managerRoles: undefined }), managed({ punchAccount: 9262 as unknown as string }),
    managed({ managerRoles: Array.from({ length: 11 }, () => term()) }),
    managed({ managerRoles: [{ ...term(), role: "chief" as ManagerInput["role"] }] }),
    managed({ managerRoles: [{ ...term(), unitId: "31" as unknown as number }] }),
  ]) assert.equal(parseEmployeeRequest({ ...save, employee }), undefined, JSON.stringify(employee).slice(0, 160))
})

test("manager terms and punch accounts are read plainly", () => {
  const values = normalizeEmployee(managed({ managerRoles: [term({ start: "", end: "" })], punchAccount: " ９２６２ " }))
  assert.deepEqual([values.managerRoles, values.punchAccount], [[term({ start: null })], "9262"])
  assert.equal("managerRoles" in normalizeEmployee(input()), false)
  assert.equal(managerTerm({ start: "2026-01-01", end: "2026-12-31" }), "2026/01/01–2026/12/31")
  assert.equal(managerTerm({ start: "2026-01-01", end: null }), "2026/01/01 起")
  assert.equal(managerTerm({ start: null, end: "2026-12-31" }), "–2026/12/31")
  assert.equal(managerTerm({ start: null, end: null }), "")
})

test("manager rows and punch accounts follow the database's rules", () => {
  const context = { creating: false, today: "2026-12-08", employeeId: 7, admin: adminOptions }
  const issue = (changes: Partial<EmployeeInput>, extra: Partial<Parameters<typeof employeeIssues>[1]> = {}) =>
    employeeIssues(normalizeEmployee(managed(changes)), { ...context, ...extra })
  assert.deepEqual(issue({ managerRoles: [term(), term({ unitId: 1, role: "deputy" }), term({ unitId: 1, role: "head" })],
    punchAccount: "9262" }), {})
  const cases: [Partial<EmployeeInput>, IssueKey, string][] = [
    [{ managerRoles: [term({ unitId: null })] }, "managerRoles.0.unitId", "請選擇單位。"],
    [{ managerRoles: [term({ role: null })] }, "managerRoles.0.role", "請選擇角色。"],
    [{ managerRoles: [term({ role: "deputy" })] }, "managerRoles.0.role", "這個單位不能指定這個角色。"],
    [{ managerRoles: [term({ unitId: 1, role: "acting" })] }, "managerRoles.0.role", "這個單位不能指定這個角色。"],
    [{ managerRoles: [term({ start: "1899-12-31" })] }, "managerRoles.0.start", "請輸入 1900 年以後的日期。"],
    [{ managerRoles: [term({ end: "1899-12-31", start: null })] }, "managerRoles.0.end", "請輸入 1900 年以後的日期。"],
    [{ managerRoles: [term({ end: "2026-11-30" })] }, "managerRoles.0.end", "迄日不能早於起日。"],
    [{ managerRoles: [term(), term({ role: "acting", start: "2027-01-01" })] }, "managerRoles.1.start", "這筆主管職和前面的期間重疊。"],
    [{ managerRoles: [term({ unitId: 30, start: null })] }, "managerRoles.0.start",
      "這段期間已有主管：T9008 前任主管（2020/01/01–2026/11/30）。請調整這筆的起迄日，或先填寫對方的迄日。"],
    [{ managerRoles: [term({ unitId: 2, role: "head", start: "2030-01-01" })] }, "managerRoles.0.start",
      "這段期間已有代理主管：T9009 代理人員。請調整這筆的起迄日，或先填寫對方的迄日。"],
    [{ punchAccount: "92a5" }, "punchAccount", "打卡帳號須為 1–24 位數字。"],
    [{ punchAccount: "9".repeat(25) }, "punchAccount", "打卡帳號須為 1–24 位數字。"],
    [{ punchAccount: "9239" }, "punchAccount", "打卡帳號 9239 已對應到 T9009 代理人員，請先在該員工的資料中移除。"],
  ]
  for (const [changes, field, message] of cases) assert.deepEqual(issue(changes), { [field]: message }, JSON.stringify(changes))
  // A term may start right after the last one ended; deputies of the hospital never clash with its head.
  assert.deepEqual(issue({ managerRoles: [term({ unitId: 30, start: "2026-12-01" })] }), {})
  assert.deepEqual(issue({ managerRoles: [term({ unitId: 1, role: "deputy" }), term({ unitId: 1, role: "deputy", start: "2027-01-01" })] }),
    { "managerRoles.1.start": "這筆主管職和前面的期間重疊。" })
  // The person's own current assignment is replaced by the form; the account they hold is theirs to keep.
  assert.deepEqual(issue({ managerRoles: [term({ unitId: 3, start: "2026-12-08" })], punchAccount: "9100" }), {})
  // Someone else's assignment that the form names by id is this person's, so it does not count.
  assert.deepEqual(issue({ managerRoles: [term({ id: 51, unitId: 2, role: "acting", start: null })] }), {})
  // A role set before the current rules stays while its unit stays.
  const original = managed({ managerRoles: [term({ id: 4, role: "deputy" })] })
  assert.deepEqual(issue({ managerRoles: [term({ id: 4, role: "deputy" })] }, { original }), {})
  assert.deepEqual(issue({ managerRoles: [term({ id: 4, role: "deputy", unitId: 30, start: "2026-12-01" })] }, { original }),
    { "managerRoles.0.role": "這個單位不能指定這個角色。" })
  // Without active devices no account can be given.
  assert.deepEqual(issue({ punchAccount: "9262" }, { admin: { ...adminOptions, devices: [] } }),
    { punchAccount: "目前沒有啟用中的卡機，無法設定打卡帳號。" })
})

test("the devices' lists and punches are checked against the person", () => {
  const person = { name: "合成員工", hireDate: "2026-12-01" }
  assert.deepEqual(punchAccountNotes("9262", person, adminOptions), [{ tone: "info", text: "卡機名單：合成 員工" }])
  assert.deepEqual(punchAccountNotes("9263", person, adminOptions), [
    { tone: "info", text: "卡機名單：別人" },
    { tone: "warning", text: "卡機名單上的姓名與員工姓名不同，請確認是同一人。" },
    { tone: "warning", text: "這個帳號在到職日前已有打卡（最早 2019/03/04），請確認沒有其他人用過。" },
  ])
  assert.deepEqual(punchAccountNotes("9264", person, adminOptions),
    [{ tone: "warning", text: "卡機名單沒有這個帳號，請確認卡機上已建立。" }])
  assert.deepEqual(punchAccountNotes("9265", { name: null, hireDate: null }, adminOptions),
    [{ tone: "warning", text: "卡機名單沒有這個帳號，請確認卡機上已建立。" }])
  for (const account of [null, "", "92a"]) assert.deepEqual(punchAccountNotes(account, person, adminOptions), [])
})

test("an administrator's form starts from the record's assignments and accounts", () => {
  assert.deepEqual(blankEmployee(true), { ...blankEmployee(), managerRoles: [], punchAccount: null })
  const stored = {
    ...input(), employeeId: 7, unitPath: "護理部", jobTitle: null, jobDuty: null, employmentType: null, avatarUrl: null,
    lineBoundAt: null, createdAt: "2026-12-08T10:00:00+08:00", updatedAt: "2026-12-08T10:00:00+08:00",
    managerRoles: [{ id: 4, unitId: 3, unitPath: "護理部", role: "head", start: null, end: "2027-01-31", inPolicy: true }],
    licenses: [], punchAccounts: [], punchAccount: "9262", history: [], historyTotal: 0,
    compLeave: { set: false, openingMinutes: 0, isTest: false, setAt: null, earnedMinutes: 0, balanceMinutes: 0, pendingMinutes: 0,
      plannedMinutes: 0, availableMinutes: 0, nextExpiry: null, expiredMinutes: 0, overtime: [] },
    annualLeave: { set: false, openingMinutes: null, setAt: null, balanceMinutes: null, pendingMinutes: 0, plannedMinutes: 0, availableMinutes: null,
      nextGrant: null, hireDate: null },
  } as EmployeeRecord
  assert.deepEqual(employeeInput(stored, true), managed({
    managerRoles: [{ id: 4, unitId: 3, role: "head", start: null, end: "2027-01-31" }], punchAccount: "9262",
  }))
  assert.equal("managerRoles" in employeeInput(stored), false)
})

test("manager and punch account changes read like rows", () => {
  const actor = { employeeId: 1, employeeNo: "P001", name: "院長" }
  assert.deepEqual(changeLines({ at: "2026-12-08T10:00:00+08:00", action: "updated", actor, changes: [
    { field: "managerRoles", before: null, after: "護理部 主管（2026/12/01 起）" },
    { field: "managerRoles", before: "管理部 代理主管", after: "管理部 代理主管（–2026/12/31）" },
    { field: "punchAccounts", before: "9239", after: null },
    { field: "punchAccounts", before: null, after: "9264" },
  ] }), ["新增主管職：護理部 主管（2026/12/01 起）", "主管職：管理部 代理主管 → 管理部 代理主管（–2026/12/31）",
    "刪除打卡帳號：9239", "新增打卡帳號：9264"])
  assert.equal(issueKey({ field: "managerRoles", index: 1, part: "start" }), "managerRoles.1.start")
  assert.equal(issueKey({ field: "managerRoles" }), undefined)
})

test("特休起始餘額 changes read as hours, with their note under them", () => {
  const actor = { employeeId: 1, employeeNo: "P001", name: "院長" }
  assert.equal(changeFieldLabels.annualLeaveOpening, "特休起始餘額")
  assert.deepEqual(changeLines({ at: "2026-12-11T10:00:00+08:00", action: "updated", actor, changes: [
    { field: "annualLeaveOpening", before: null, after: "16 小時", note: "上線前結餘" },
    { field: "annualLeaveOpening", before: "16 小時", after: "16.5 小時" },
  ] }), ["特休起始餘額：未設定 → 16 小時", "特休起始餘額備註：上線前結餘", "特休起始餘額：16 小時 → 16.5 小時"])
})

test("the opening 補休 is typed in hours and minutes of 5", () => {
  const hours = "請輸入 0 到 2400 小時、以 5 分鐘為單位的時數。"
  assert.equal(compOpeningProblem(16, 5), undefined)
  assert.equal(compOpeningProblem(0, 0), undefined)
  assert.equal(compOpeningProblem(2400, 0), undefined)
  // A part left empty counts as 0 beside the other.
  assert.equal(compOpeningProblem(16, null), undefined)
  assert.equal(compOpeningProblem(null, 35), undefined)
  assert.equal(compOpeningProblem(null, null), "請輸入時數。")
  for (const [whole, rest] of [[16, 7], [16, 60], [1.5, 0], [-1, 0], [2400, 5]]) assert.equal(compOpeningProblem(whole, rest), hours)
  assert.equal(changeFieldLabels.compLeaveOpening, "補休起始餘額")
  assert.deepEqual(changeLines({ at: "2026-12-24T01:00:00Z", action: "updated", actor: null, changes: [
    { field: "compLeaveOpening", before: "35 小時（測試值）", after: "16 小時 5 分", note: "醫院紀錄" },
    { field: "compLeaveOpening", before: null, after: "0 小時" },
  ] }), ["補休起始餘額：35 小時（測試值） → 16 小時 5 分", "補休起始餘額備註：醫院紀錄", "補休起始餘額：未設定 → 0 小時"])
})

test("the opening 特休 is whole half hours up to 2400 hours with a short note", () => {
  const hours = "請輸入 0 到 2400 小時、以 0.5 小時為單位的時數。"
  assert.deepEqual(annualOpeningProblems(16.5, ""), {})
  assert.deepEqual(annualOpeningProblems(0, "上線前結餘"), {})
  assert.deepEqual(annualOpeningProblems(null, ""), { hours: "請輸入時數。" })
  assert.deepEqual(annualOpeningProblems(1.25, ""), { hours })
  assert.deepEqual(annualOpeningProblems(2400.5, ""), { hours })
  assert.deepEqual(annualOpeningProblems(-0.5, ""), { hours })
  assert.deepEqual(annualOpeningProblems(8, "說".repeat(201)), { note: "備註最多 200 字。" })
})

test("only a complete opening 特休 request passes", () => {
  assert.deepEqual(parseOpeningPost({ employeeId: 7, minutes: 960 }), { employeeId: 7, minutes: 960 })
  assert.deepEqual(parseOpeningPost({ employeeId: 7, minutes: 990, note: " 上線前結餘 " }),
    { employeeId: 7, minutes: 990, note: "上線前結餘" })
  assert.deepEqual(parseOpeningPost({ employeeId: 7, minutes: 0, note: "  " }), { employeeId: 7, minutes: 0 })
  for (const body of [null, [], { employeeId: 7 }, { employeeId: "7", minutes: 960 }, { employeeId: 7, minutes: "960" },
    { employeeId: 0, minutes: 960 }, { employeeId: 7, minutes: 960, extra: 1 }, { employeeId: 7, minutes: 960, note: 3 },
    { employeeId: 7, minutes: 960, note: "說".repeat(201) }]) {
    assert.equal(parseOpeningPost(body), null)
  }
})
