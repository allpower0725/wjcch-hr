import assert from "node:assert/strict"
import test from "node:test"

import { chosenCovers, initialLeaveValues, leaveDayLabel, leaveEndChoices, leaveStartChoices, noStartDayText, type LeaveDay } from "./leave-times"

const day = (date: string, name: string, ...parts: [string, string][]): LeaveDay => ({
  date,
  day: { kind: "work", code: name, name, start: parts[0][0], end: parts.at(-1)![1] },
  segments: parts.map(([start, end]) => ({ start, end })),
})
const twoPart = day("2026-12-18", "白班", ["2026-12-18T08:00:00+08:00", "2026-12-18T12:00:00+08:00"],
  ["2026-12-18T13:00:00+08:00", "2026-12-18T17:00:00+08:00"])
const night = day("2026-12-19", "大夜", ["2026-12-19T22:00:00+08:00", "2026-12-20T06:00:00+08:00"])
const offGrid = day("2026-12-21", "早班", ["2026-12-21T07:45:00+08:00", "2026-12-21T16:15:00+08:00"])
const stamps = (choices: { stamp: string }[]) => choices.map((choice) => choice.stamp.slice(11))

test("a two-part shift starts and ends only within its parts", () => {
  assert.deepEqual(stamps(leaveStartChoices(twoPart)), ["08:00", "08:30", "09:00", "09:30", "10:00", "10:30", "11:00", "11:30",
    "13:00", "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30"])
  assert.deepEqual(stamps(leaveEndChoices(twoPart)), ["08:30", "09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "12:00",
    "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30", "17:00"])
  assert.deepEqual(stamps(leaveEndChoices(twoPart, "2026-12-18T13:00")).slice(0, 2), ["13:30", "14:00"])
})

test("a shift crossing midnight lists the next day's times as 次日", () => {
  assert.deepEqual(leaveStartChoices(night).at(-1), { stamp: "2026-12-20T05:30", label: "次日 05:30" })
  assert.deepEqual(leaveEndChoices(night).at(-1), { stamp: "2026-12-20T06:00", label: "次日 06:00" })
  assert.equal(leaveStartChoices(night)[0].label, "22:00")
})

test("a shift off the half hour keeps its own start and end", () => {
  assert.deepEqual(stamps(leaveStartChoices(offGrid)).slice(0, 2), ["07:45", "08:00"])
  assert.deepEqual(stamps(leaveEndChoices(offGrid)).slice(-2), ["16:00", "16:15"])
})

test("a day reads as its date, shift and hours", () => {
  assert.equal(leaveDayLabel(twoPart), "12/18（五）白班 08:00–17:00")
  assert.equal(leaveDayLabel(night), "12/19（六）大夜 22:00–次日 06:00")
  assert.equal(leaveDayLabel(day("2026-12-27", "N班", ["2026-12-28T00:00:00+08:00", "2026-12-28T08:00:00+08:00"])),
    "12/27（日）N班 12/28 00:00–08:00")
})

test("the form opens on the whole shift of a day it was given, or on the leave sent before", () => {
  const days = [twoPart, night]
  assert.deepEqual(initialLeaveValues(days, days, { date: "2026-12-19" }), {
    startDate: "2026-12-19", start: "2026-12-19T22:00", endDate: "2026-12-19", end: "2026-12-20T06:00" })
  assert.deepEqual(initialLeaveValues(days, days, { date: "2026-12-20" }), { startDate: null, start: null, endDate: null, end: null })
  assert.deepEqual(initialLeaveValues(days, days, {
    previous: { startsAt: "2026-12-18T10:00:00+08:00", endsAt: "2026-12-20T02:00:00+08:00" } }), {
    startDate: "2026-12-18", start: "2026-12-18T10:00", endDate: "2026-12-19", end: "2026-12-20T02:00" })
  assert.deepEqual(initialLeaveValues([night], days, {
    previous: { startsAt: "2026-12-18T10:00:00+08:00", endsAt: "2026-12-18T12:00:00+08:00" } }), {
    startDate: null, start: null, endDate: null, end: null })
})

test("only 代班人 still offered for a shift from today on are sent, by date", () => {
  const shift = (date: string, ...ids: number[]) => ({ date, candidates: ids.map((employeeId) => ({ employeeId })) })
  const shifts = [shift("2026-12-19", 7, 8), { date: "2026-12-16" }, shift("2026-12-18", 7), shift("2026-12-20")]
  // A pick for a past shift, for someone no longer offered, or for a day the period left is not sent.
  assert.deepEqual(chosenCovers(shifts, { "2026-12-19": 8, "2026-12-18": 7, "2026-12-16": 7, "2026-12-20": 7, "2026-12-25": 7 },
    "2026-12-17"), [{ date: "2026-12-18", employeeId: 7 }, { date: "2026-12-19", employeeId: 8 }])
  assert.deepEqual(chosenCovers(shifts, { "2026-12-18": 9 }, "2026-12-17"), [])
  assert.deepEqual(chosenCovers(shifts, {}, "2026-12-17"), [])
})

test("a month without a shift to choose says whether its roster is in force", () => {
  assert.equal(noStartDayText("2026-12", "2026-12-22", false), "12 月班表尚未生效")
  assert.equal(noStartDayText("2027-01", "2026-12-22", false), "1 月班表尚未生效")
  assert.equal(noStartDayText("2026-12", "2026-12-22", true), "這個月沒有可以請假的班")
  assert.equal(noStartDayText("2026-12", "2026-12-22"), "這個月沒有可以請假的班")
  // Leave can start seven days back, so the month before still counts early in a month, and no longer after that.
  assert.equal(noStartDayText("2026-11", "2026-12-05", false), "11 月班表尚未生效")
  assert.equal(noStartDayText("2026-11", "2026-12-22", false), "這個月沒有可以請假的班")
})
