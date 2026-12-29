import assert from "node:assert/strict"
import test from "node:test"
import { autoShifts, refillable } from "./auto-roster-plan"
import type { AutoSetting } from "./auto-roster"
import { dutyBadge, dutyNotice, dutyOf, dutyShifts, dutyTimes, withDuty } from "./duty"
import { rosterEntrySummary, rosterShiftChoices } from "./roster-calendar"
import { parseRosterEdit, type RosterDay, type RosterEntry, type RosterShiftType } from "./roster-draft"
import { dayLabelText, type DayLabel } from "./shift-swap"
import { dutyMinutes, parseShiftTypeRequest } from "./shift-types"
import {
  differences, dutyCounts, dutyNotices, fromChanges, hasDuty, parseSheetChanges, sameEntry, sheetRows, shiftEntry, toChanges, type SheetPerson, type UnitSheet,
} from "./unit-sheet"
import { openSheet, sheetReducer, type SheetWork } from "./unit-sheet-state"
import { sheetExport } from "./unit-sheet-xlsx"

const type = (id: number, code: string, kind: RosterShiftType["kind"], name: string, ...defaults: [number, number][]): RosterShiftType => ({
  id, code, name, kind, selectable: true, legacy: false, departmentId: 1, note: null, defaults: defaults.map(([start, end]) => ({ start, end })),
})
const A = type(1, "A", "work", "A班", [480, 960])
const B = type(2, "B", "work", "B班", [960, 1440])
const R = type(3, "R", "off", "一般休假")
const DUTY = type(4, "DUTY", "duty", "值班", [1440, 1920])
const shifts = [A, B, R, DUTY]
const month = "2027-03"
const duty = dutyOf(DUTY)
const day = (employeeId: number, date: string, shift: RosterShiftType, held = false): RosterDay =>
  ({ employeeId, date: `${month}-${date}`, ...withDuty(shiftEntry(shift), held ? duty : null) }) as RosterDay
const person = (employeeId: number): SheetPerson => ({ employeeId, employeeNo: `T${employeeId}`, name: `合成${employeeId}`, source: "member", key: "k",
  status: "submitted", annualLeave: { set: true, openMinutes: 960 }, compLeave: { openMinutes: 480 } })
const sheet = (more: Partial<UnitSheet> = {}): UnitSheet => ({
  unit: { id: 1, name: "合成單位" } as UnitSheet["unit"], month, baseKey: "b", people: [person(1), person(2)],
  days: [day(1, "01", B, true), day(1, "02", R), day(2, "01", A)], previous: [], before: [], leaveDays: [], wholeLeaveDays: [], longLeaves: null, shifts, plan: null,
  version: null, effective: false, route: [],
  stage: { replaces: false, hospitalSender: false, needsHospitalAction: false, routeReason: null }, ...more,
})
const at = (work: SheetWork, id: number, date: string) => work.rows.get(id)?.get(`${month}-${date}`)
const cell = (employeeId: number, date: string) => ({ employeeId, date: `${month}-${date}` })

test("值班 is offered beside the shifts, never as one", () => {
  assert.deepEqual(dutyShifts(shifts), [DUTY])
  assert.deepEqual(rosterShiftChoices(shifts).map((shift) => shift.code), ["A", "B", "R"])
  assert.deepEqual(autoShifts(shifts).map((shift) => shift.code), ["A", "B"])
  assert.equal(rosterEntrySummary(withDuty(shiftEntry(B), duty), shifts), "B班 · 16:00–24:00 ＋ 值班")
  assert.equal(rosterEntrySummary(withDuty(shiftEntry(R), duty), shifts), "一般休假 ＋ 值班")
  assert.equal(dutyBadge("值班"), "值")
  assert.equal(dutyBadge("二線值班"), "二")
  assert.equal(dutyTimes(duty), "次日 00–08")
})

test("a saved day names its 值班 by a code alone", () => {
  const edit = (entry: object) => parseRosterEdit({ unitId: 1, employeeId: 1, month, dates: [`${month}-01`], revision: 0, entry })
  const off = { kind: "off", code: "R", note: null, segments: [] }
  assert.deepEqual(edit({ ...off, duty })?.entry?.duty, { code: "DUTY", start: 1440, end: 1920 })
  assert.equal(edit(off)?.entry && "duty" in edit(off)!.entry!, false)
  for (const bad of [null, {}, { ...duty, code: "B+X" }, { ...duty, start: 1920 }, { ...duty, end: 2880 }]) assert.equal(edit({ ...off, duty: bad }), undefined)
})

test("the times of 值班 are looked at against the person's own shifts", () => {
  const notice = (...days: RosterDay[]) => {
    const row = sheetRows(days).get(1)!
    return dutyNotice((date) => row.get(date), `${month}-04`)
  }
  assert.equal(notice(day(1, "04", B, true)), undefined)
  assert.equal(notice(day(1, "04", B, true), day(1, "05", B)), undefined)
  assert.equal(notice(day(1, "04", B, true), day(1, "05", A)), "值班後緊接著 3/5 08:00 上班")
  const night = type(5, "N", "work", "N班", [1380, 1860])
  assert.equal(notice(day(1, "04", night, true)), "值班時間和 3/4 的班重疊")
  assert.equal(notice(day(1, "04", R, true), day(1, "05", type(6, "E", "work", "E班", [420, 900]))), "值班時間和 3/5 的班重疊")
  assert.equal(notice(day(1, "04", B)), undefined)
})

test("another shift keeps the day's 值班, clearing the day takes both, and one step back returns them", () => {
  const opened = openSheet(sheet())
  const swapped = sheetReducer(opened, { type: "put", cells: [cell(1, "01")], entry: shiftEntry(A), stroke: 1 })
  assert.deepEqual([at(swapped, 1, "01")?.code, at(swapped, 1, "01")?.duty], ["A", duty])
  const cleared = sheetReducer(swapped, { type: "put", cells: [cell(1, "01")], entry: null, stroke: 2 })
  assert.equal(at(cleared, 1, "01"), undefined)
  assert.equal(at(sheetReducer(cleared, { type: "undo" }), 1, "01")?.duty?.code, "DUTY")
})

test("值班 goes only on days that hold something, and comes off again", () => {
  const added = sheetReducer(openSheet(sheet()), { type: "duty", cells: [cell(1, "01"), cell(1, "02"), cell(1, "03")], duty, stroke: 1 })
  assert.equal(added.edits.get(1)?.size, 1)
  assert.deepEqual([at(added, 1, "02")?.code, at(added, 1, "02")?.duty?.code, at(added, 1, "03")], ["R", "DUTY", undefined])
  const off = sheetReducer(added, { type: "duty", cells: [cell(1, "02")], duty: null, stroke: 2 })
  assert.equal(off.edits.size, 0)
  assert.equal(sheetReducer(off, { type: "duty", cells: [cell(1, "03")], duty, stroke: 3 }), off)
})

test("a changed 值班 is a change that is kept, sent and shown", () => {
  const base = sheetRows(sheet().days)
  const work = sheetReducer(openSheet(sheet()), { type: "duty", cells: [cell(1, "01")], duty: null, stroke: 1 })
  const more = sheetReducer(work, { type: "duty", cells: [cell(2, "01")], duty, stroke: 2 })
  const changes = toChanges(more.edits)
  assert.deepEqual(changes.map((change) => [change.employeeId, change.code, change.duty]), [[1, "B", undefined], [2, "A", "DUTY"]])
  assert.equal("duty" in changes[0], false)
  assert.deepEqual(parseSheetChanges(changes, month), changes)
  assert.equal(parseSheetChanges([{ ...changes[0], duty: "no" }], month), undefined)
  assert.equal(parseSheetChanges([{ ...changes[0], kind: null, code: null, starts: [], ends: [], duty: "DUTY" }], month), undefined)
  assert.deepEqual(fromChanges(changes, sheet(), base).get(2)?.get(`${month}-01`)?.duty, duty)
  assert.equal(differences(sheet().people, base, more.rows, month).length, 2)
  assert.equal(sameEntry(withDuty(shiftEntry(B), duty), shiftEntry(B)), false)
})

test("自動排班 leaves days with 值班 as they are", () => {
  const setting = { people: [{ employeeId: 2, mode: "auto", codes: ["A"] }] } as unknown as Pick<AutoSetting, "people">
  const filled = new Map([["2/2027-03-02", "A"], ["2/2027-03-03", "A"]])
  const run = sheetReducer(openSheet(sheet()), { type: "fill", filled,
    cells: ["02", "03"].map((date) => ({ ...cell(2, date), entry: shiftEntry(A) })) })
  const held = sheetReducer(run, { type: "duty", cells: [cell(2, "03")], duty, stroke: 5 })
  assert.deepEqual(refillable(held.edits, held.filled, setting, shifts), [cell(2, "02")])
})

test("counts leave out days wholly on leave, which ask for someone else until a 代班人 takes them", () => {
  const days = [day(1, "01", B, true), day(1, "02", B, true), day(1, "03", R, true), day(2, "02", B, true)]
  const rows = sheetRows(days)
  const leaveDays: UnitSheet["leaveDays"] = [{ employeeId: 1, date: `${month}-01`, duty: "open" }, { employeeId: 1, date: `${month}-02`, duty: "covered" },
    { employeeId: 2, date: `${month}-02` }]
  const counts = dutyCounts(rows, sheet({ leaveDays }))
  assert.deepEqual([...counts.people], [[1, 1], [2, 1]])
  assert.deepEqual(counts.days.slice(0, 4), [0, 1, 1, 0])
  assert.deepEqual([...dutyNotices(1, rows.get(1)!, sheet({ leaveDays }))], [[`${month}-01`, { kind: "leave", text: "已請假，值班請改派" }]])
  const away = dutyCounts(rows, sheet({ longLeaves: [{ employeeId: 2, first: `${month}-02`, last: `${month}-05` }] }))
  assert.equal(away.people.get(2), 0)
  assert.equal(hasDuty([A, R], sheetRows([day(1, "01", B)]).values()), false)
  assert.equal(hasDuty([A, R], rows.values()), true)
})

test("the Excel file has 值班 only where the unit has it", () => {
  const rows = sheetRows(sheet().days)
  const file = (duties?: ReturnType<typeof dutyCounts>, kinds = shifts) => sheetExport({ sheet: sheet({ shifts: kinds }), people: sheet().people.map((item) => ({ person: item })),
    rows, reference: rows, calendar: null, counts: [0, 1, 2].map(() => Array(31).fill(1)), duties, short: new Map(), offGaps: new Map(), notes: [], at: "2026-12-25T09:30" })
  type Written = { value?: unknown; type?: unknown } | null
  const values = (data: ReturnType<typeof file>["data"]) => data.map((row) => (row as Written[]).map((item) => item?.value))
  const withIt = values(file(dutyCounts(rows, sheet())).data)
  assert.equal(withIt[4][1], "B\n值")
  assert.deepEqual(withIt[3].slice(32), ["休假\n天", "工時\n小時", "值班\n次", "特休\n小時", "補休\n小時"])
  assert.equal(withIt[4][34], 1)
  assert.deepEqual(withIt.find((row) => row[0] === "值班")?.slice(1, 4), [1, 0, 0])
  assert.ok(withIt.some((row) => row[0] === "值" && row[1] === "值班　次日 00:00–08:00"))
  const plain = file(undefined, [A, B, R])
  assert.equal(values(plain.data)[3].length, 36)
  assert.equal(values(plain.data).some((row) => row[0] === "值班" || row[0] === "值"), false)
})

test("班別設定 takes 值班 for a unit, with one stretch of time", () => {
  const base = { action: "create", unitId: 7, code: "DUTY", name: "值班", note: null, starts: [1440], ends: [1920], duty: true }
  assert.deepEqual(parseShiftTypeRequest(base), base)
  assert.equal(parseShiftTypeRequest({ ...base, unitId: null }), undefined)
  assert.equal(parseShiftTypeRequest({ ...base, starts: [0, 120], ends: [60, 180] }), undefined)
  assert.equal(parseShiftTypeRequest({ ...base, duty: false }), undefined)
  assert.equal(dutyMinutes(undefined).length, 96)
  assert.deepEqual(dutyMinutes(1450, 1440).slice(0, 2), [1450, 1470])
})

test("調班 and 代班 name the 值班 that goes with a day", () => {
  const label: DayLabel = { kind: "work", code: "B", name: "B班", start: "2027-03-01T16:00:00+08:00", end: "2027-03-02T00:00:00+08:00" }
  const plain = dayLabelText(label, "2027-03-01")
  assert.equal(dayLabelText({ ...label, duty: { code: "DUTY", name: "值班" } }, "2027-03-01"), `${plain} ＋ 值班`)
  assert.equal(dayLabelText({ kind: "off", code: "R", name: "休假", start: null, end: null, duty: { code: "DUTY", name: "值班" } }, "2027-03-01"), "休假 ＋ 值班")
})
