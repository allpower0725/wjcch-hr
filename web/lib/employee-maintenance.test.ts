import assert from "node:assert/strict"
import test from "node:test"

import { avatarSource, employeeDate, filterEmployees, licensePeriod, missingIdentity, parseEmployeeRequest, phoneText,
  punchAccountLines, statusCounts, unitLabels, unitScope, type EmployeeSummary, type EmployeeUnit } from "./employee-maintenance"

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
