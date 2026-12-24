import assert from "node:assert/strict"
import test from "node:test"

import { hasCarriedWork, workWindow, groupRosterDays } from "./roster-calendar"
import type { RosterDay, RosterSegment } from "./roster-draft"
import {
  initialRosterView, mergeUnitDays, ownDayLabel, ownFirst, rosterEffectLabel, rosterMemberStatusLabel, shiftBadge, shiftTone,
  workingCount,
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

test("the roster opens on the month until it is sent and on the week from then on", () => {
  for (const asked of [undefined, "edit", ["week"]]) {
    for (const status of ["draft", "returned"] as const) assert.equal(initialRosterView(asked, status), "month")
    for (const status of ["submitted", "effective", "leave", undefined] as const) assert.equal(initialRosterView(asked, status), "week")
  }
})

test("a view the address asks for wins over the roster's status", () => {
  assert.equal(initialRosterView("week", "draft"), "week")
  assert.equal(initialRosterView("month", "effective"), "month")
})

test("shifts take their colour from when they start, days off from what they are", () => {
  const tone = (...times: [number, number][]) => shiftTone("work", "D", times.map(([start, end]) => ({ start: start * 60, end: end * 60 })))
  assert.deepEqual([tone([8, 16]), tone([8, 12], [13, 17]), tone([13, 17]), tone([8, 20])], ["day", "day", "day", "day"])
  assert.deepEqual([tone([16, 24]), tone([13, 21])], ["evening", "evening"])
  assert.deepEqual([tone([0, 8]), tone([20, 32])], ["night", "night"])
  assert.deepEqual(["R", "OFF", "RQ", "AL", "CL"].map((code) => shiftTone("off", code, [])), ["off", "off", "requested", "annual", "comp"])
})

test("shiftBadge names the day's shift, and offers a blank day only when it can be filled in", () => {
  assert.equal(shiftBadge(day(1, "2026-12-01"), true), "D")
  assert.equal(shiftBadge({ code: "R" }, false), "休")
  assert.equal(shiftBadge({ code: "AL" }, false), "特")
  assert.equal(shiftBadge({ code: "RQ" }, false), "預")
  assert.equal(shiftBadge({ code: "CL" }, false), "補")
  assert.equal(shiftBadge(undefined, true), "＋")
  assert.equal(shiftBadge(undefined, false), "")
})

test("workWindow tells which ranges come from effective days", () => {
  const grouped = groupRosterDays([day(1, "2026-12-01", true), day(1, "2026-12-02")]).get(1)
  assert.deepEqual(workWindow(grouped, "2026-12-01", 0, 1440), [{ start: 480, end: 960, effective: true, carried: false }])
  assert.deepEqual(workWindow(grouped, "2026-12-02", 0, 1440), [{ start: 480, end: 960, effective: false, carried: false }])
})

test("a shift past midnight shows on the next day as carried from the day before", () => {
  const night = (segments: RosterSegment[]) =>
    groupRosterDays([{ ...day(1, "2026-12-27", true), kind: "work", segments } as RosterDay])
  const after = night([{ start: "00:00", end: "08:00", startNextDay: true, endNextDay: true }])
  assert.deepEqual(workWindow(after.get(1), "2026-12-27", 0, 1440), [])
  assert.deepEqual(workWindow(after.get(1), "2026-12-28", 0, 1440), [{ start: 0, end: 480, effective: true, carried: true }])
  const across = night([{ start: "20:00", end: "08:00", startNextDay: false, endNextDay: true }])
  assert.deepEqual(workWindow(across.get(1), "2026-12-27", 0, 1440), [{ start: 1200, end: 1440, effective: true, carried: false }])
  const evening = night([{ start: "16:00", end: "00:00", startNextDay: false, endNextDay: true }])
  assert.deepEqual([after, across, evening].map(hasCarriedWork), [true, true, false])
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
