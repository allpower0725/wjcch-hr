import assert from "node:assert/strict"
import test from "node:test"

import { workWindow, groupRosterDays } from "./roster-calendar"
import type { RosterDay } from "./roster-draft"
import {
  initialRosterView, mergeUnitDays, ownDayLabel, ownFirst, rosterEffectLabel, rosterMemberStatusLabel, shiftBadge, workingCount,
} from "./roster-view"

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

test("the roster opens on the week unless the month is asked for, old 班表編輯 links included", () => {
  assert.equal(initialRosterView("month"), "month")
  for (const value of ["week", "edit", undefined, ["month"]]) assert.equal(initialRosterView(value), "week")
})

test("shiftBadge names the day's shift, and offers a blank day only when it can be filled in", () => {
  assert.equal(shiftBadge(day(1, "2026-12-01"), true), "D")
  assert.equal(shiftBadge({ code: "R" }, false), "休")
  assert.equal(shiftBadge({ code: "AL" }, false), "特")
  assert.equal(shiftBadge(undefined, true), "＋")
  assert.equal(shiftBadge(undefined, false), "")
})

test("workWindow tells which ranges come from effective days", () => {
  const grouped = groupRosterDays([day(1, "2026-12-01", true), day(1, "2026-12-02")]).get(1)
  assert.deepEqual(workWindow(grouped, "2026-12-01", 0, 1440), [{ start: 480, end: 960, effective: true }])
  assert.deepEqual(workWindow(grouped, "2026-12-02", 0, 1440), [{ start: 480, end: 960, effective: false }])
})

test("roster status labels say plainly whether a schedule is in force", () => {
  assert.equal(rosterEffectLabel({ effective: true }), "已生效")
  assert.equal(rosterEffectLabel({ effective: undefined }), "尚未生效")
  assert.deepEqual(["draft", "submitted", "returned", "effective", "leave"].map((status) =>
    rosterMemberStatusLabel(status as Parameters<typeof rosterMemberStatusLabel>[0])),
  ["未送出", "已送出・尚未生效", "已退回", "已生效", "整月長假"])
})

test("ownFirst puts the viewer first and keeps everyone else in order", () => {
  const people = [{ employeeId: 3, name: "C" }, { employeeId: 1, name: "A" }, { employeeId: 2, name: "B" }]
  assert.deepEqual(ownFirst(people, 2).map((person) => person.employeeId), [2, 3, 1])
  assert.deepEqual(ownFirst(people, 9).map((person) => person.employeeId), [3, 1, 2])
  assert.deepEqual(ownFirst(people, undefined).map((person) => person.employeeId), [3, 1, 2])
  assert.deepEqual(people.map((person) => person.employeeId), [3, 1, 2])
})

test("workingCount counts only people who work that day, not days off or blank days", () => {
  const off: RosterDay = { employeeId: 2, date: "2026-12-01", code: "OFF", note: null, kind: "off", segments: [] }
  const days = groupRosterDays([day(1, "2026-12-01", true), off, day(3, "2026-12-02", false)])
  const people = [{ employeeId: 1 }, { employeeId: 2 }, { employeeId: 3 }]
  assert.equal(workingCount(people, days, "2026-12-01"), 1)
  assert.equal(workingCount(people, days, "2026-12-02"), 1)
  assert.equal(workingCount(people, days, "2026-12-03"), 0)
})

test("ownDayLabel reads the viewer's own day aloud, marking shifts not yet in force when asked", () => {
  assert.equal(ownDayLabel(day(1, "2026-12-01", true), true), "我上班 08:00–16:00")
  assert.equal(ownDayLabel(day(1, "2026-12-01", false), true), "我上班 08:00–16:00（尚未生效）")
  assert.equal(ownDayLabel(day(1, "2026-12-01", false), false), "我上班 08:00–16:00")
  assert.equal(ownDayLabel(undefined, true), "我休假")
})
