import assert from "node:assert/strict"
import test from "node:test"
import type { AutoSetting } from "./auto-roster"
import {
  autoInput, autoView, blanksToFill, daysOffGaps, filledCells, filledEntry, parseAutoPost, refillable, sheetShortages, withoutShifts, type AutoRead,
} from "./auto-roster-plan"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import { sheetRows, shiftEntry, toChanges, withEdits, type SheetPerson, type UnitSheet } from "./unit-sheet"
import { openSheet, sheetReducer } from "./unit-sheet-state"

const shift = (id: number, code: string, kind: "work" | "off", ...defaults: [number, number][]) => ({
  id, code, name: `${code} 班`, kind, selectable: true, defaults: defaults.map(([start, end]) => ({ start, end })),
}) as unknown as RosterShiftType
const D = shift(1, "D", "work", [480, 960])
const N = shift(2, "N", "work", [1440, 1920])
const R = shift(3, "R", "off")
const RQ = shift(4, "RQ", "off")
const shifts = [D, N, R, RQ]
const month = "2027-03"
const date = (day: number) => `${month}-${String(day).padStart(2, "0")}`
const day = (employeeId: number, on: string, type: RosterShiftType): RosterDay => ({ employeeId, date: on, ...shiftEntry(type) }) as RosterDay
const person = (employeeId: number): SheetPerson => ({ employeeId, employeeNo: `T${employeeId}`, name: `合成${employeeId}`, source: "member", key: "k",
  status: "submitted", annualLeave: {}, compLeave: {} })
const sheet = (more: Partial<UnitSheet> = {}): UnitSheet => ({
  unit: { id: 1, name: "合成單位" } as UnitSheet["unit"], month, baseKey: "b", people: [person(1), person(2), person(3)],
  days: [day(1, date(2), RQ), day(2, date(3), D)], previous: [], before: [day(2, "2027-02-28", N)], leaveDays: [], wholeLeaveDays: [], longLeaves: null, shifts, plan: null,
  version: null, effective: false, route: [],
  stage: { replaces: false, hospitalSender: false, needsHospitalAction: false, routeReason: null }, ...more,
})
const setting: AutoSetting = { spans: [{ start: 480, end: 960, need: [1, 1, 1, 1, 1, 1, 1, 1] }], maxRun: 5, minRest: 660, people: [
  { employeeId: 1, mode: "rotate", codes: ["D", "N"] }, { employeeId: 2, mode: "fixed", codes: ["D"] }, { employeeId: 3, mode: "skip", codes: ["D"] }] }
const employment = [1, 2, 3].map((employeeId) => ({ employeeId, from: null as string | null, to: null as string | null }))
const read = (more: Partial<AutoRead> = {}): AutoRead =>
  ({ revision: 1, setting, employment, filled: null, history: [], ...more })
const none = new Set<string>()

test("the window opens with the unit's setting, or one suggested when there is none", () => {
  const view = autoView(sheet(), read(), new Set([date(1)]))
  assert.deepEqual([view.suggested, view.known, view.setting, view.daysOff], [false, false, setting, 9])
  const history = Array.from({ length: 28 }, (_, index) => [1, `2027-02-${String(index + 1).padStart(2, "0")}`, "D", [480], [960]] as [number, string, string, number[], number[]])
  const suggested = autoView(sheet(), read({ setting: null, history }), none)
  assert.equal(suggested.suggested, true)
  assert.deepEqual(suggested.setting.people[0].codes, ["D"])
  assert.deepEqual(suggested.setting.spans.map(({ start, end }) => [start, end]), [[480, 960]])
})

test("only blank days of people who are there and are planned get filled", () => {
  const rows = openSheet(sheet()).rows
  const there = [{ ...employment[0], from: date(11) }, ...employment.slice(1)]
  const blanks = blanksToFill(sheet(), rows, setting, there)
  assert.equal(blanks.get(1)!.length, 21)
  assert.equal(blanks.get(2)!.length, 30)
  assert.equal(blanks.has(3), false)
})

test("a run may fill again what the last one did, but not what the head changed", () => {
  const base = sheetRows(sheet().days)
  const filled = filledCells([{ employeeId: 1, date: date(4), code: "D" }, { employeeId: 1, date: date(5), code: "D" },
    { employeeId: 1, date: date(6), code: "D" }, { employeeId: 3, date: date(4), code: "D" }])
  const edits = withEdits(new Map(), base, [
    { employeeId: 1, date: date(4), entry: shiftEntry(D) }, { employeeId: 1, date: date(5), entry: shiftEntry(N) },
    { employeeId: 1, date: date(6), entry: { ...shiftEntry(D), note: "支援" } }, { employeeId: 1, date: date(7), entry: shiftEntry(D) },
    { employeeId: 3, date: date(4), entry: shiftEntry(D) }])
  assert.deepEqual(refillable(edits, filled, setting, shifts), [{ employeeId: 1, date: date(4) }])
  assert.deepEqual(refillable(edits, undefined, setting, shifts), [])
})

test("a run is one step, and going back also takes back what counts as filled", () => {
  const known = filledCells([{ employeeId: 1, date: date(9), code: "N" }])
  const first = filledCells([{ employeeId: 1, date: date(4), code: "D" }])
  let work = openSheet(sheet())
  const cells = [4, 5, 6].map((on) => ({ employeeId: 1, date: date(on), entry: shiftEntry(on === 6 ? R : D) }))
  work = sheetReducer(work, { type: "fill", cells, filled: first, known })
  assert.equal(work.rows.get(1)!.size, 4)
  assert.equal(work.filled, first)
  work = sheetReducer(work, { type: "undo" })
  assert.equal(work.rows.get(1)!.size, 1)
  assert.equal(work.filled, known)
  assert.equal(work.past.length, 0)
})

test("the solver gets the sheet with its changes, the month before it and the lately worked shifts", () => {
  const history: (AutoRead)["history"] = [[1, "2026-12-01", "D", [480], [960]], [1, "2027-02-27", "N", [1440], [1920]], [1, "2027-02-28", "R", [], []]]
  const changes = toChanges(withEdits(new Map(), sheetRows(sheet().days), [{ employeeId: 1, date: date(8), entry: shiftEntry(D) }]))
  const { input, kept } = autoInput({ sheet: sheet(), read: read({ history }), setting, holidays: none, changes, daysOff: { 1: 8 } })
  const [first, second, third] = input.people
  assert.deepEqual([...first.row.keys()].sort(), ["2027-02-27", "2027-02-28", date(2), date(8)])
  assert.deepEqual(first.past, { D: 1, N: 1 })
  assert.equal(first.daysOff, 8)
  assert.equal(first.open.length, 29)
  assert.deepEqual(second.row.get("2027-02-28")?.ranges, [{ start: 1440, end: 1920 }])
  assert.deepEqual(third.open, [])
  assert.deepEqual(kept.map((cell) => `${cell.employeeId} ${cell.date.slice(8)} ${cell.code}`), ["1 02 RQ", "1 08 D", "2 03 D"])
  assert.deepEqual(input.shifts.map((item) => item.code), ["D", "N"])
})

test("nobody is planned on 長假, and a shift left there staffs nothing", () => {
  const away = sheet({ longLeaves: [{ employeeId: 2, first: date(1), last: date(20) }] })
  const { input } = autoInput({ sheet: away, read: read(), setting, holidays: none, changes: [], daysOff: {} })
  assert.deepEqual(input.people[1].row.get(date(3))?.ranges, [])
  assert.equal(input.people[1].open[0], date(21))
  assert.ok(sheetShortages(away, openSheet(away).rows, setting, none).some((item) => item.date === date(3)))
  assert.ok(!sheetShortages(sheet(), openSheet(sheet()).rows, setting, none).some((item) => item.date === date(3)))
})

test("leave of a whole shift staffs nothing either, and the day is not filled", () => {
  const away = sheet({ wholeLeaveDays: [{ employeeId: 2, date: "2027-02-28" }, { employeeId: 2, date: date(3) }] })
  const { input } = autoInput({ sheet: away, read: read(), setting, holidays: none, changes: [], daysOff: {} })
  const { row, open } = input.people[1]
  assert.deepEqual([row.get("2027-02-28")?.ranges, row.get(date(3))], [[], { employeeId: 2, date: date(3), code: "D", ranges: [] }])
  assert.equal(open.includes(date(3)), false)
  assert.ok(sheetShortages(away, openSheet(away).rows, setting, none).some((item) => item.date === date(3)))
})

test("days off too few or too many are told for those whose days are filled", () => {
  const rows = openSheet(sheet({ days: [day(1, date(2), RQ), day(1, date(3), R), day(2, date(3), D)] })).rows
  assert.deepEqual([...daysOffGaps(rows, setting, { 1: 5, 2: 3, 3: 8 })], [[1, -3], [2, -3]])
  assert.deepEqual([...daysOffGaps(rows, setting, { 1: 2, 2: 0 })], [])
  assert.deepEqual([...daysOffGaps(rows, setting, { 1: 0, 2: 1 })], [[1, 2], [2, -1]])
  // Someone the run had no number for, or whose days it leaves alone, has nothing to differ from.
  assert.deepEqual([...daysOffGaps(rows, setting, { 2: 0 })], [])
  assert.deepEqual([...daysOffGaps(rows, { people: setting.people.map((item) => ({ ...item, mode: "skip" as const })) }, { 1: 0, 2: 1 })], [])
})

test("a unit without rosters names everyone who still needs a shift", () => {
  const view = autoView(sheet(), read({ revision: 0, setting: null }), none)
  assert.deepEqual([view.suggested, view.known, [...withoutShifts(view.setting)]], [true, false, [1, 2, 3]])
  const people = [{ ...setting.people[0], codes: [] }, setting.people[1], { ...setting.people[2], codes: [] }]
  assert.deepEqual([...withoutShifts({ people })], [1])
})

test("a filled cell gets the shift's own times", () => {
  assert.deepEqual(filledEntry("D", shifts), shiftEntry(D))
  assert.equal(filledEntry("ZZ", shifts), undefined)
})

test("requests are read strictly", () => {
  const run = { action: "run", unitId: 1, month, revision: 1, baseKey: "a".repeat(32), daysOff: { 1: 9 }, changes: [] }
  assert.deepEqual(parseAutoPost(run), run)
  const save = { action: "setting", unitId: 1, month, revision: 0, setting }
  assert.deepEqual(parseAutoPost(save), save)
  for (const wrong of [null, [], { ...run, action: "fill" }, { ...run, baseKey: "x" }, { ...run, daysOff: { 1: 32 } }, { ...run, daysOff: { x: 1 } },
    { ...run, daysOff: [] }, { ...run, changes: undefined }, { ...run, month: "2027-13" }, { ...run, unitId: "1" },
    { ...save, setting: { ...setting, maxRun: 0 } }, { ...save, revision: -1 }]) assert.equal(parseAutoPost(wrong), undefined, JSON.stringify(wrong))
})
