import assert from "node:assert/strict"
import test from "node:test"

import {
  rosterAllowanceNote, rosterHours, rosterMonthHours, rosterShiftChoices, rosterShiftFor, rosterShiftTitle,
  segmentGap,
} from "./roster-calendar"
import { rosterCodePattern, rosterMinutes, type RosterDay, type RosterShiftType } from "./roster-draft"

const h = (start: string, end: string, nextDay = false) =>
  ({ start: rosterMinutes(start, false), end: rosterMinutes(end, nextDay) })

const shift = (fields: Partial<RosterShiftType> & Pick<RosterShiftType, "id" | "code">): RosterShiftType => ({
  name: fields.code,
  kind: "work",
  legacy: false,
  departmentId: null,
  selectable: true,
  note: null,
  defaults: [{ start: 480, end: 960 }],
  ...fields,
})

const workDay = (date: string, code: string, start: string, end: string, endNextDay: boolean): RosterDay => ({
  employeeId: 1,
  date,
  code,
  note: null,
  kind: "work",
  segments: [{ start, end, startNextDay: false, endNextDay }],
})

test("allowance uses 18:00 to 08:00 for shifts up to eight hours", () => {
  assert.deepEqual(rosterHours([h("16:00", "00:00", true)]), { work: 480, allowance: 360 })
  assert.deepEqual(rosterHours([h("00:00", "08:00")]), { work: 480, allowance: 480 })
  assert.deepEqual(rosterHours([h("08:00", "12:00"), h("18:00", "22:00")]), { work: 480, allowance: 240 })
  assert.deepEqual(rosterHours([h("08:00", "16:00")]), { work: 480, allowance: 0 })
})

test("allowance uses 16:00 to 08:00 for shifts over eight hours", () => {
  assert.deepEqual(rosterHours([h("08:00", "20:00")]), { work: 720, allowance: 240 })
  assert.deepEqual(rosterHours([h("20:00", "08:00", true)]), { work: 720, allowance: 720 })
  assert.deepEqual(rosterHours([h("16:00", "08:00", true)]), { work: 960, allowance: 960 })
  assert.deepEqual(rosterHours([h("08:30", "12:30"), h("13:30", "21:30")]), { work: 720, allowance: 330 })
})

test("rosterMonthHours judges each whole shift before splitting it by month", () => {
  const days = new Map<string, RosterDay>([
    ["2026-11-30", workDay("2026-11-30", "N8", "20:00", "08:00", true)],
    ["2026-12-10", workDay("2026-12-10", "D", "08:00", "16:00", false)],
    ["2026-12-20", { employeeId: 1, date: "2026-12-20", code: "R", note: null, kind: "off", segments: [] }],
    ["2026-12-31", workDay("2026-12-31", "Q", "16:00", "04:00", true)],
  ])
  assert.deepEqual(rosterMonthHours(days, "2026-12"), { work: 1440, allowance: 960 })
  assert.deepEqual(rosterMonthHours(days, "2027-01"), { work: 240, allowance: 240 })
  assert.deepEqual(rosterMonthHours(undefined, "2026-12"), { work: 0, allowance: 0 })
})

test("rosterShiftFor prefers the shift id, then a selectable shift with the same code", () => {
  const defaultD = shift({ id: 4, code: "D", selectable: false })
  const unitD = shift({ id: 40, code: "D", departmentId: 7, defaults: [{ start: 480, end: 1200 }] })
  const shifts = [unitD, defaultD]
  const entry = workDay("2026-12-01", "D", "08:00", "16:00", false)
  assert.equal(rosterShiftFor({ ...entry, shiftId: 4 }, shifts), defaultD)
  assert.equal(rosterShiftFor(entry, [defaultD, unitD]), unitD)
  assert.equal(rosterShiftFor({ ...entry, code: "Z" }, shifts), undefined)
})

test("rosterShiftChoices keeps the original shift only when its code is free", () => {
  const unitD = shift({ id: 40, code: "D", departmentId: 7 })
  const defaultD = shift({ id: 4, code: "D", selectable: false })
  const retired = shift({ id: 41, code: "Q", departmentId: 7, selectable: false })
  const off = shift({ id: 1, code: "R", kind: "off", defaults: [] })
  const shifts = [unitD, off, defaultD, retired]
  const entry = workDay("2026-12-01", "D", "08:00", "16:00", false)
  assert.deepEqual(rosterShiftChoices(shifts).map((item) => item.id), [40, 1])
  assert.deepEqual(rosterShiftChoices(shifts, { ...entry, shiftId: 4 }).map((item) => item.id), [40, 1])
  assert.deepEqual(rosterShiftChoices(shifts, { ...entry, code: "Q", shiftId: 41 }).map((item) => item.id), [40, 41, 1])
})

test("rosterShiftChoices lists work shifts, then leave types, then legacy shifts, as the menu groups them", () => {
  const leave = shift({ id: 1, code: "R", kind: "off", defaults: [] })
  const unitShift = shift({ id: 80, code: "T9", departmentId: 7 })
  const sickLeave = shift({ id: 2, code: "L", kind: "off", defaults: [] })
  const legacy = shift({ id: 3, code: "X", legacy: true, selectable: false })
  const entry = { code: "X", note: null, kind: "work" as const, segments: [] }
  assert.deepEqual(rosterShiftChoices([leave, unitShift, sickLeave]).map((item) => item.id), [80, 1, 2])
  assert.deepEqual(rosterShiftChoices([legacy, leave, unitShift], entry).map((item) => item.id), [80, 1, 3])
})

test("rosterShiftTitle shows the code only when the name does not start with it", () => {
  assert.equal(rosterShiftTitle(shift({ id: 1, code: "A", name: "A 班" })), "A 班")
  assert.equal(rosterShiftTitle(shift({ id: 2, code: "D", name: "D班" })), "D班")
  assert.equal(rosterShiftTitle(shift({ id: 3, code: "D", name: "日班" })), "D 日班")
  assert.equal(rosterShiftTitle(shift({ id: 4, code: "R", name: "一般休假", kind: "off", defaults: [] })), "一般休假")
  assert.equal(rosterShiftTitle(shift({ id: 5, code: "X", name: "其他工作", legacy: true, selectable: false })), "其他工作")
})

test("rosterCodePattern accepts colon and dash codes that start with a letter", () => {
  for (const code of ["B3", "NB", "P:5-9", "P:6-10", "A"]) assert.ok(rosterCodePattern.test(code), code)
  for (const code of ["6-10", "d8", "ABCDEFGHIJKLM", "", "P 6"]) assert.ok(!rosterCodePattern.test(code), code)
})

test("segmentGap asks for punching from 3 hours between two parts of a shift", () => {
  const part = (start: string, end: string, startNextDay = false, endNextDay = startNextDay) => ({ start, end, startNextDay, endNextDay })
  const split = [part("08:00", "12:00"), part("18:00", "21:30")]
  assert.equal(segmentGap(split, 0), undefined)
  assert.deepEqual(segmentGap(split, 1), { punch: true, text: "中間相隔 6 小時，12:00 下班與 18:00 上班都要打卡" })
  assert.equal(segmentGap([part("08:00", "12:00"), part("15:00", "17:00")], 1)?.punch, true)
  assert.deepEqual(segmentGap([part("08:00", "12:00"), part("14:50", "17:00")], 1),
    { punch: false, text: "中間相隔 2 小時 50 分，不用打卡" })
  assert.equal(segmentGap([part("08:00", "12:00"), part("12:30", "17:00")], 1)?.text, "中間相隔 30 分，不用打卡")
  assert.equal(segmentGap([part("08:00", "12:00"), part("12:00", "17:00")], 1), undefined)
})

test("segmentGap measures from the part before in time, across midnight and in any order", () => {
  const part = (start: string, end: string, startNextDay = false, endNextDay = startNextDay) => ({ start, end, startNextDay, endNextDay })
  const late = [part("04:00", "08:00", true), part("16:00", "00:00", false, true)]
  assert.deepEqual(segmentGap(late, 0), { punch: true, text: "中間相隔 4 小時，24:00 下班與 次日 04:00 上班都要打卡" })
  assert.equal(segmentGap(late, 1), undefined)
})

test("rosterAllowanceNote states both allowance windows", () => {
  assert.equal(rosterAllowanceNote, "加給：班次工時 8 小時以內為 18:00–次日 08:00；超過 8 小時為 16:00–次日 08:00。")
})
