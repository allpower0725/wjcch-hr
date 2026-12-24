import assert from "node:assert/strict"
import test from "node:test"

import { leavePlanProblem, leaveRoom, plannedDaysOff, wholeDays } from "./roster-days-off"
import type { RosterDay } from "./roster-draft"

const off = (date: string, code = "AL", employeeId = 1): RosterDay =>
  ({ employeeId, date, code, note: null, kind: "off", segments: [] })
const base = { code: "AL" as const, availableMinutes: 960, employeeId: 1, month: "2027-01", today: "2026-12-22", away: () => false }

test("plannedDaysOff counts only the person's 一般休假 and 預約休 of the month", () => {
  const days = [off("2027-01-02", "R"), off("2027-01-03", "R"), off("2027-01-04"), off("2027-01-05", "R", 2), off("2027-02-01", "R"), off("2027-01-06", "RQ")]
  assert.equal(plannedDaysOff(days, 1, "2027-01"), 3)
})

test("the hours free for a date follow what was saved since the page loaded", () => {
  const loaded = [off("2027-01-04"), off("2027-01-05")]
  assert.deepEqual(leaveRoom({ ...base, loaded, current: loaded, dates: ["2027-01-10"] }), { minutes: 960, kept: 0 })
  // One more saved takes a day; the day being edited gives its own back.
  const more = [...loaded, off("2027-01-06")]
  assert.deepEqual(leaveRoom({ ...base, loaded, current: more, dates: ["2027-01-10"] }), { minutes: 480, kept: 0 })
  assert.deepEqual(leaveRoom({ ...base, loaded, current: more, dates: ["2027-01-06"] }), { minutes: 960, kept: 1 })
  assert.deepEqual(leaveRoom({ ...base, loaded, current: [], dates: ["2027-01-10"] }), { minutes: 1920, kept: 0 })
  // Someone else's days, and days inside 長假, take nothing.
  assert.equal(leaveRoom({ ...base, loaded: [], current: [off("2027-01-06", "AL", 2)], dates: [] }).minutes, 960)
  assert.equal(leaveRoom({ ...base, loaded: [], current: [off("2027-01-06")], dates: [], away: () => true }).minutes, 960)
})

test("a past month sets nothing aside before it is sent, so its own days count here", () => {
  const loaded = [off("2026-11-04"), off("2026-11-05")]
  assert.deepEqual(leaveRoom({ ...base, month: "2026-11", loaded, current: loaded, dates: ["2026-11-06"] }), { minutes: 0, kept: 0 })
  assert.deepEqual(leaveRoom({ ...base, month: "2026-12", loaded: [off("2026-12-30")], current: [off("2026-12-30")], dates: ["2026-12-31"] }),
    { minutes: 960, kept: 0 })
})

test("特休假 says how many days still fit, and days that hold it already can be saved again", () => {
  assert.equal(wholeDays(2250), 4)
  assert.equal(wholeDays(-480), 0)
  assert.equal(leavePlanProblem("AL", { minutes: 960, kept: 0 }, 2), undefined)
  assert.equal(leavePlanProblem("AL", { minutes: 960, kept: 0 }, 3), "特休餘額不足，這次最多可排 2 天。")
  assert.equal(leavePlanProblem("AL", { minutes: 450, kept: 0 }, 1), "特休餘額不足 8 小時，不能排特休假。")
  assert.equal(leavePlanProblem("AL", { minutes: -480, kept: 1 }, 1), undefined)
})

test("補休假 has its own hours, apart from 特休假", () => {
  const comp = { ...base, code: "CL" as const, availableMinutes: 1830 }
  assert.deepEqual(leaveRoom({ ...comp, loaded: [], current: [off("2027-01-06"), off("2027-01-07", "CL")], dates: ["2027-01-10"] }), { minutes: 1350, kept: 0 })
  assert.equal(leavePlanProblem("CL", { minutes: 1830, kept: 0 }, 3), undefined)
  assert.equal(leavePlanProblem("CL", { minutes: 1830, kept: 0 }, 4), "補休餘額不足，這次最多可排 3 天。")
  assert.equal(leavePlanProblem("CL", { minutes: 475, kept: 0 }, 1), "補休餘額不足 8 小時，不能排補休假。")
})
