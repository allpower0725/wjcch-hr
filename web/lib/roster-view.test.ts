import assert from "node:assert/strict"
import test from "node:test"

import { workWindow, groupRosterDays } from "./roster-calendar"
import type { RosterDay } from "./roster-draft"
import { effectiveDays, mergeUnitDays, rosterEffectLabel, rosterMemberStatusLabel } from "./roster-view"

const day = (employeeId: number, date: string, effective?: boolean, note: string | null = null): RosterDay => ({
  employeeId, date, code: "D", note, kind: "work", effective,
  segments: [{ start: "08:00", end: "16:00", startNextDay: false, endNextDay: false }],
})

test("mergeUnitDays keeps editable people's own days and adds only colleagues from the unit view", () => {
  const own = [day(1, "2026-12-01", false, "private note"), day(1, "2026-12-02", false)]
  const unit = [day(1, "2026-12-01", false), day(2, "2026-12-01", true), day(3, "2026-12-03", false)]
  const merged = mergeUnitDays(own, unit, [1])
  assert.deepEqual(merged.map((item) => [item.employeeId, item.date]),
    [[1, "2026-12-01"], [1, "2026-12-02"], [2, "2026-12-01"], [3, "2026-12-03"]])
  assert.equal(merged[0].note, "private note")
  assert.equal(mergeUnitDays(own, undefined, [1]), own)
})

test("effectiveDays hides everything that has not taken effect only when asked", () => {
  const days = [day(1, "2026-12-01", true), day(1, "2026-12-02", false), day(1, "2026-12-03")]
  assert.equal(effectiveDays(days, false), days)
  assert.deepEqual(effectiveDays(days, true).map((item) => item.date), ["2026-12-01"])
})

test("workWindow tells which ranges come from effective days", () => {
  const grouped = groupRosterDays([day(1, "2026-12-01", true), day(1, "2026-12-02")]).get(1)
  assert.deepEqual(workWindow(grouped, "2026-12-01", 0, 1440), [{ start: 480, end: 960, effective: true }])
  assert.deepEqual(workWindow(grouped, "2026-12-02", 0, 1440), [{ start: 480, end: 960, effective: false }])
})

test("roster status labels say plainly whether a schedule is in force", () => {
  assert.equal(rosterEffectLabel({ effective: true }), "已生效")
  assert.equal(rosterEffectLabel({ effective: undefined }), "尚未生效")
  assert.deepEqual(["draft", "submitted", "returned", "effective"].map((status) =>
    rosterMemberStatusLabel(status as Parameters<typeof rosterMemberStatusLabel>[0])),
  ["未送出", "已送出・尚未生效", "已退回", "已生效"])
})
