import assert from "node:assert/strict"
import test from "node:test"

import { accessLevels, accessTime, grantBlocker, noteLength, parseAccessRequest, type AccessEmployee, type AccessFeature } from "./feature-access"

function feature(changes: Partial<AccessFeature> = {}): AccessFeature {
  return {
    key: "employee_maintenance", title: "員工資料維護", description: "新增與編輯全院員工的資料",
    defaultLevels: ["executive", "department", "admin"], allowGrant: true, members: [], grants: [], history: [],
    ...changes,
  }
}

function person(changes: Partial<AccessEmployee> = {}): AccessEmployee {
  return { employeeId: 7, employeeNo: "P001", name: "王院長", unit: "烏日澄清醫院", jobTitle: "院長", levels: [], ...changes }
}

test("a grant needs a feature code, a positive employee id and a trimmed note", () => {
  assert.deepEqual(parseAccessRequest({ action: "grant", feature: "employee_maintenance", employeeId: 7, note: "　院長 " }), {
    action: "grant", feature: "employee_maintenance", employeeId: 7, note: "院長",
  })
  for (const employeeId of [0, -1, 1.5, "7", 2_147_483_648, null]) {
    assert.equal(parseAccessRequest({ action: "grant", feature: "employee_maintenance", employeeId, note: "院長" }), undefined)
  }
  for (const code of ["Employee", "ab", "員工", 3]) {
    assert.equal(parseAccessRequest({ action: "grant", feature: code, employeeId: 7, note: "院長" }), undefined)
  }
})

test("notes are required and hold at most 200 characters", () => {
  const request = { action: "revoke", grantId: 3 }
  assert.deepEqual(parseAccessRequest({ ...request, note: "職務調整" }), { action: "revoke", grantId: 3, note: "職務調整" })
  for (const note of [undefined, null, "", "  ", "　", 5, "字".repeat(201)]) {
    assert.equal(parseAccessRequest({ ...request, note }), undefined)
  }
  assert.ok(parseAccessRequest({ ...request, note: "字".repeat(200) }))
  assert.equal(noteLength(" 😀字 "), 2)
  assert.equal(parseAccessRequest({ action: "remove", grantId: 3, note: "x" }), undefined)
  assert.equal(parseAccessRequest([]), undefined)
})

test("people who already have the feature cannot be granted it again", () => {
  assert.equal(grantBlocker(feature(), person()), undefined)
  assert.equal(grantBlocker(feature(), person({ levels: ["unit", "department"] })), "已是部級主管，依職務可使用")
  assert.equal(grantBlocker(feature({ defaultLevels: ["admin"] }), person({ levels: ["department"] })), undefined)
  const granted = feature({
    grants: [{
      grantId: 1, grantedAt: "2026-12-08T01:00:00Z", note: "院長",
      employee: { employeeId: 7, employeeNo: "P001", name: "王院長", unit: "烏日澄清醫院", employment: "active" },
      grantedBy: { employeeId: 2, employeeNo: "P271", name: "管理者" },
    }],
  })
  assert.equal(grantBlocker(granted, person()), "已個別指定")
})

test("a feature can be open to unit managers by their post", () => {
  assert.deepEqual(accessLevels, ["executive", "department", "unit", "admin"])
  const open = feature({ defaultLevels: ["unit", "department", "executive", "admin"] })
  assert.equal(grantBlocker(open, person({ levels: ["unit"] })), "已是單位主管，依職務可使用")
  assert.equal(grantBlocker(feature(), person({ levels: ["unit"] })), undefined)
})

test("times show in Taipei", () => {
  assert.equal(accessTime("2026-12-07T16:05:00Z"), "2026/12/08 00:05")
})
