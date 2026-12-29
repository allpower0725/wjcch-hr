import assert from "node:assert/strict"
import test from "node:test"

import { longLeaveLabel, longLeaveOn, mergeLongLeaves, onLeaveDay, workedDays, type LongLeave } from "./long-leave"
import { groupRosterDays } from "./roster-calendar"
import type { RosterDay } from "./roster-draft"
import { ownDayLabel, workingCount } from "./roster-view"

const leave: LongLeave = { employeeId: 1, first: "2027-03-02", last: "2027-03-03" }
const day = (employeeId: number, date: string, kind: "work" | "off" = "work"): RosterDay => ({
  employeeId, date, note: null, ...kind === "off" ? { code: "R", kind, segments: [] }
    : { code: "D", kind, segments: [{ start: "08:00", end: "16:00", startNextDay: false, endNextDay: false }] },
})

test("長假 covers both its first and its last day, for its person only", () => {
  assert.deepEqual(["2027-03-01", "2027-03-02", "2027-03-03", "2027-03-04"].map((date) => longLeaveOn([leave], 1, date)),
    [undefined, leave, leave, undefined])
  assert.equal(longLeaveOn([leave], 2, "2027-03-02"), undefined)
  assert.equal(longLeaveOn(undefined, 1, "2027-03-02"), undefined)
})

test("the type shows only where it is known", () => {
  assert.equal(longLeaveLabel(leave), "長假")
  assert.equal(longLeaveLabel({ ...leave, type: "parental" }), "長假（育嬰假）")
  const known: LongLeave[] = [{ ...leave, type: "parental" }]
  const other: LongLeave = { ...leave, employeeId: 2 }
  assert.deepEqual(mergeLongLeaves(known, [leave, other]), [known[0], other])
  assert.deepEqual(mergeLongLeaves(known, undefined), known)
})

test("nobody counts as working on their 長假", () => {
  const days = groupRosterDays([day(1, "2027-03-01"), day(1, "2027-03-02"), day(1, "2027-03-03", "off"), day(2, "2027-03-02")])
  const people = [{ employeeId: 1, name: "A" }, { employeeId: 2, name: "B" }]
  assert.equal(workedDays(days, []), days)
  const worked = workedDays(days, [leave])
  assert.equal(workingCount(people, days, "2027-03-02"), 2)
  assert.equal(workingCount(people, worked, "2027-03-02"), 1)
  assert.equal(workingCount(people, worked, "2027-03-01"), 1)
  assert.equal(worked.get(1)?.get("2027-03-03")?.kind, "off")
  assert.equal(ownDayLabel(days.get(1)?.get("2027-03-02"), true, leave), "我長假")
})

test("a whole shift on approved leave leaves the count, unless the day changed since", () => {
  const leaveDays = [{ employeeId: 1, date: "2027-03-01" }]
  const inForce = { ...day(1, "2027-03-01"), effective: true }
  assert.equal(onLeaveDay(leaveDays, inForce), true)
  assert.equal(onLeaveDay(leaveDays, { ...inForce, effective: false }), false)
  assert.equal(onLeaveDay(leaveDays, { ...day(1, "2027-03-01", "off"), effective: true }), false)
  assert.equal(onLeaveDay(leaveDays, { ...inForce, employeeId: 2 }), false)
  assert.equal(onLeaveDay(undefined, inForce), false)

  // Whoever covers the shift counts, the one on leave does not.
  const days = groupRosterDays([inForce, { ...day(2, "2027-03-01"), effective: true }, { ...day(1, "2027-03-02"), effective: true }])
  const people = [{ employeeId: 1 }, { employeeId: 2 }]
  const worked = workedDays(days, [], leaveDays)
  assert.deepEqual([workingCount(people, days, "2027-03-01"), workingCount(people, worked, "2027-03-01")], [2, 1])
  assert.equal(workingCount(people, worked, "2027-03-02"), 1)
  assert.equal(ownDayLabel(inForce, true, undefined, true), "我休假")
})
