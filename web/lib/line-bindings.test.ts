import assert from "node:assert/strict"
import test from "node:test"

import { filterCounts, lineBindingTime, matchesFilter, matchesSearch, missingData, parseLineBindingRequest,
  type LineBindingEmployee } from "./line-bindings"

const bindingId = "3695ACD4-88E0-4AF3-B74D-214E561F9A19"

function person(changes: Partial<LineBindingEmployee> = {}): LineBindingEmployee {
  return {
    employeeId: 1, employeeNo: "A0001", name: "王小明", unit: "病房組", employment: "active",
    hasNationalId: true, hasBirthDate: true, binding: { id: bindingId, boundAt: "2026-11-24T03:04:54Z", lineTail: "a1b2c3" },
    ...changes,
  }
}

test("a revoke request needs a binding, a known reason and a short note", () => {
  assert.deepEqual(parseLineBindingRequest({ action: "revoke", bindingId, reason: "device_change", note: "  換新手機 " }), {
    action: "revoke", bindingId: bindingId.toLowerCase(), reason: "device_change", note: "換新手機",
  })
  assert.deepEqual(parseLineBindingRequest({ action: "revoke", bindingId, reason: "other", note: "   " }), {
    action: "revoke", bindingId: bindingId.toLowerCase(), reason: "other", note: null,
  })
  assert.equal(parseLineBindingRequest({ action: "revoke", bindingId, reason: "other", note: "字".repeat(200) })?.action, "revoke")
  for (const request of [
    { action: "revoke", bindingId, reason: "other", note: "字".repeat(201) },
    { action: "revoke", bindingId, reason: "lost" },
    { action: "revoke", bindingId: "not-a-binding", reason: "other" },
    { action: "revoke", bindingId, reason: "other", note: 1 },
    { action: "delete", bindingId, reason: "other" },
    null,
  ]) assert.equal(parseLineBindingRequest(request), undefined)
})

test("an event request accepts only known types and positive identifiers", () => {
  assert.deepEqual(parseLineBindingRequest({ action: "events" }), { action: "events", type: null, employeeId: null, before: null })
  assert.deepEqual(parseLineBindingRequest({ action: "events", type: "match_failed", employeeId: 7, before: 120 }), {
    action: "events", type: "match_failed", employeeId: 7, before: 120,
  })
  for (const request of [{ type: "deleted" }, { type: "toString" }, { employeeId: "7" }, { employeeId: 0 }, { before: 1.5 }]) {
    assert.equal(parseLineBindingRequest({ action: "events", ...request }), undefined)
  }
})

test("the list filters and search agree with their counts", () => {
  const employees = [
    person(),
    person({ employeeId: 2, employeeNo: "B0002", name: "陳美玲", unit: "門診組", binding: null, hasBirthDate: false }),
    person({ employeeId: 3, employeeNo: "C0003", name: "林大同", employment: "resigned" }),
  ]
  assert.deepEqual(filterCounts(employees), { all: 3, bound: 2, unbound: 1, incomplete: 1, resigned: 1 })
  assert.deepEqual(filterCounts(employees, "病房"), { all: 2, bound: 2, unbound: 0, incomplete: 0, resigned: 1 })
  assert.equal(matchesSearch(employees[1], " ｂ0002 "), true)
  assert.equal(matchesSearch(employees[1], "王"), false)
  assert.equal(matchesFilter(employees[2], "resigned"), true)
  assert.equal(matchesFilter(person({ employment: "resigned", binding: null }), "resigned"), false)
  assert.deepEqual(missingData(employees[1]), ["出生日期"])
  assert.deepEqual(missingData(person({ hasNationalId: false, hasBirthDate: false })), ["身分證字號", "出生日期"])
})

test("times are shown in Taiwan time whatever offset the database used", () => {
  assert.equal(lineBindingTime("2026-11-24T03:04:54.448756+00:00"), "2026/11/24 11:04")
  assert.equal(lineBindingTime("2026-11-24T11:04:54+08:00"), "2026/11/24 11:04")
  assert.equal(lineBindingTime("2026-12-31T16:30:00Z"), "2027/01/01 00:30")
})
