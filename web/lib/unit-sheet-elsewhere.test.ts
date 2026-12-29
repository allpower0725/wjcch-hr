import assert from "node:assert/strict"
import test from "node:test"
import type { AutoSetting } from "./auto-roster"
import { autoModel } from "./auto-roster-model"
import { autoInput } from "./auto-roster-plan"
import { groupRosterDays, rosterEntrySummary } from "./roster-calendar"
import { leaveRoom } from "./roster-days-off"
import type { RosterDay, RosterEntry, RosterShiftType } from "./roster-draft"
import { sheetReminders, tightShifts } from "./roster-reminders"
import { reviewSheet, usedShifts } from "./roster-review"
import { workingCount } from "./roster-view"
import {
  differences, dutyCounts, dutyNotices, hasDuty, personTotals, sameEntry, sendProblem, sheetBase, shiftEntry, staffing, toChanges, unitDays,
  type SheetPerson, type UnitSheet,
} from "./unit-sheet"
import { mergeSheet, openSheet, sheetReducer, type SheetWork } from "./unit-sheet-state"
import { sheetExport } from "./unit-sheet-xlsx"

/** The days another unit has in force for someone who came from it. */

const shift = (id: number, code: string, kind: RosterShiftType["kind"], ...defaults: [number, number][]) => ({
  id, code, name: `${code} 班`, kind, selectable: true, defaults: defaults.map(([start, end]) => ({ start, end })),
}) as unknown as RosterShiftType
const D = shift(1, "D", "work", [480, 960])
const N = shift(2, "N", "work", [1440, 1920])
const R = shift(3, "R", "off")
const AL = shift(4, "AL", "off")
const DUTY = shift(5, "DUTY", "duty", [1440, 1920])
const month = "2027-03"
const date = (day: number) => `${month}-${String(day).padStart(2, "0")}`
const day = (employeeId: number, on: number, type: RosterShiftType, more: Partial<RosterDay> = {}): RosterDay =>
  ({ employeeId, date: date(on), ...shiftEntry(type), ...more }) as RosterDay
const former = (on: number, type: RosterShiftType, more: Partial<RosterDay> = {}) => day(1, on, type, { unit: "門診組", effective: true, ...more })
const person = (employeeId: number, more: Partial<SheetPerson> = {}): SheetPerson => ({ employeeId, employeeNo: `T${employeeId}`, name: `合成${employeeId}`,
  source: "member", key: "k", status: "submitted", annualLeave: { set: true, openMinutes: 960 }, compLeave: { openMinutes: 0 }, ...more })
const sheet = (more: Partial<UnitSheet> = {}): UnitSheet => ({
  unit: { id: 1, name: "合成單位" } as UnitSheet["unit"], month, baseKey: "b", people: [person(1), person(2)], days: [day(2, 1, D)],
  elsewhere: [former(1, D), former(2, D), former(3, AL), former(4, R)], previous: [], before: [], leaveDays: [], wholeLeaveDays: [], longLeaves: null,
  shifts: [D, N, R, AL, DUTY], plan: null, version: null, effective: false, route: [],
  stage: { replaces: false, hospitalSender: false, needsHospitalAction: false, routeReason: null }, ...more,
})
const put = (work: SheetWork, on: number, entry: RosterEntry | null) =>
  sheetReducer(work, { type: "put", cells: [{ employeeId: 1, date: date(on) }], entry, stroke: on })
const at = (work: SheetWork, on: number) => work.rows.get(1)?.get(date(on))
const none = new Set<string>()

test("a day of the unit takes the place of the former unit's, which comes back once it is cleared", () => {
  let work = openSheet(sheet())
  assert.deepEqual([at(work, 1)?.unit, work.edits.size], ["門診組", 0])
  // The same shift is still another unit's until this one gives it.
  work = put(work, 1, shiftEntry(D))
  assert.deepEqual([at(work, 1)?.unit, work.edits.get(1)?.size], [undefined, 1])
  assert.deepEqual(toChanges(work.edits).map((change) => [change.date, change.kind, change.code]), [[date(1), "work", "D"]])
  work = put(work, 1, null)
  assert.deepEqual([at(work, 1)?.unit, work.edits.size], ["門診組", 0])
  // Nothing of the former unit's can be cleared, nor given 值班.
  assert.equal(put(work, 2, null), work)
  assert.equal(sheetReducer(work, { type: "duty", cells: [{ employeeId: 1, date: date(2) }], duty: { code: "DUTY", start: 1440, end: 1920 }, stroke: 9 }), work)
})

test("a day of the roster in force taken off is kept as cleared, and read so again", () => {
  const own = sheet({ days: [day(1, 1, N)], effective: true })
  const work = put(openSheet(own), 1, null)
  assert.equal(at(work, 1)?.unit, "門診組")
  const changes = toChanges(work.edits)
  assert.deepEqual(changes.map((change) => [change.kind, change.code]), [[null, null]])
  const again = openSheet(sheet({ days: [day(1, 1, N)], effective: true, plan: { revision: 1, changes, updatedAt: "", updatedBy: "" } }))
  assert.ok(sameEntry(at(again, 1), at(work, 1)))
  assert.deepEqual(mergeSheet(own, work).edits.get(1)?.size, 1)
})

test("a 值班 of the former unit stays behind when the day is planned", () => {
  const held = sheet({ elsewhere: [former(1, D, { duty: { code: "DUTY", start: 1440, end: 1920 } }), former(2, D)] })
  const work = openSheet(held)
  assert.equal(at(put(work, 1, shiftEntry(N)), 1)?.duty, undefined)
  // It counts for the person alone; whether the unit has 值班 does not hang on it.
  assert.deepEqual([dutyCounts(work.rows, held).people.get(1), dutyCounts(work.rows, held).days[0]], [1, 0])
  assert.equal(hasDuty([D], work.rows.values()), false)
  assert.equal(dutyNotices(1, work.rows.get(1)!, held).size, 0)
})

test("those days count for the person and staff nothing here", () => {
  const month = sheet({ before: [{ ...former(1, N), date: "2027-02-28" }] })
  const { rows } = openSheet(month)
  const totals = personTotals(month.people[0], rows.get(1)!, month.month, null)
  assert.deepEqual([totals.off, totals.workMinutes, totals.annual], [1, 960, 480])
  assert.deepEqual(staffing(rows, month)[0].slice(0, 2), [1, 0])
  assert.equal(staffing(rows, month)[2][0], 0)
  // Rest and days in a row do not ask for whom they were worked.
  assert.deepEqual(tightShifts(1, rows.get(1)!, month, { maxRun: 1, minRest: 660 }).rests.map((rest) => rest.to), [date(1)])
  assert.equal(tightShifts(1, rows.get(1)!, month, { maxRun: 1, minRest: 0 }).runs.length, 1)
  const reminded = sheetReminders({ sheet: month, people: month.people, rows, holidays: none, settled: true,
    rules: { maxRun: 9, minRest: 0, daysOff: {}, worked: {}, spans: [{ start: 480, end: 960, need: [1, 1, 1, 1, 1, 1, 1, 1] }] } })
  assert.deepEqual([reminded.short.has(`0/${date(1)}`), reminded.short.has(`0/${date(2)}`)], [false, true])
  assert.deepEqual(unitDays(rows), { units: new Map([[1, ["門診組"]]]), days: 4, title: "1 人有原單位的班" })
})

test("a unit that planned nothing itself has nothing to send", () => {
  const empty = sheet({ days: [] })
  assert.equal(sendProblem(empty, new Map(), openSheet(empty).rows), "請先排定至少一筆班次或休假。")
})

test("自動排班 leaves them alone, counts them for the person and not for the unit's headcount", () => {
  const setting: AutoSetting = { spans: [{ start: 480, end: 960, need: [1, 1, 1, 1, 1, 1, 1, 1] }], maxRun: 5, minRest: 660,
    people: [{ employeeId: 1, mode: "skip", codes: ["D"] }, { employeeId: 2, mode: "rotate", codes: ["D"] }] }
  const from = sheet({ days: [], elsewhere: [1, 2, 3].map((on) => former(on, D)) })
  const read = { revision: 1, setting, employment: [1, 2].map((employeeId) => ({ employeeId, from: null, to: null })), filled: null, history: [] }
  const { input, kept } = autoInput({ sheet: from, read, setting, holidays: none, changes: [], daysOff: { 2: 8 } })
  assert.deepEqual([kept, [...input.people[0].elsewhere!].length, input.people[0].row.size], [[], 3, 3])
  // Someone is still needed on each of those days, though a colleague works elsewhere then.
  const missing = (from: typeof input) => new Set(autoModel(from).text.match(/short_[0-3]_0 >=/g)).size
  assert.equal(missing(input), 4)
  assert.equal(missing({ ...input, people: input.people.map((item) => ({ ...item, elsewhere: undefined })) }), 1)
})

test("主管簽核 marks what takes the place of a former unit's day still in force", () => {
  const review = (effective: boolean) => reviewSheet({ caseId: "9", people: [person(1), person(2)] as never, days: [day(1, 1, N), day(2, 1, D)],
    elsewhere: [former(1, D, { effective }), former(2, D)], changes: [] })
  const changed = (found: ReturnType<typeof review>) => differences(found.people, found.reference, found.rows, month)
    .flatMap((item) => item.days.map((cell) => [cell.date, cell.before?.unit, cell.before?.code, cell.after?.code]))
  assert.deepEqual(changed(review(true)), [[date(1), "門診組", "D", "N"]])
  // Once in force itself, it differs from nothing.
  assert.deepEqual(changed(review(false)), [])
  assert.deepEqual(usedShifts(new Map([[1, new Map([[date(2), former(2, N) as RosterEntry]])]]), [D, N]), [])
})

test("the Excel file names the unit and the times of its shifts", () => {
  const from = sheet()
  const { rows, base } = openSheet(from)
  const { data } = sheetExport({ sheet: from, people: [{ person: from.people[0], badge: "門診組" }], rows, reference: base, calendar: null,
    counts: staffing(rows, from), short: new Map(), offGaps: new Map(), notes: [], at: "2027-03-01T09:30" })
  const cells = data as ({ value?: unknown; borderStyle?: string; backgroundColor?: string } | null)[][]
  assert.deepEqual([cells[4][0]?.value, cells[4][1]?.value, cells[4][1]?.borderStyle, cells[4][1]?.backgroundColor], ["合成1（門診組）", "D", "dashed", "#E9EDF2"])
  const texts = cells.map((row) => row[0]?.value)
  assert.deepEqual(texts.slice(texts.indexOf("原單位的班（灰底）")), ["原單位的班（灰底）", "門診組　D　08:00–16:00"])
  assert.ok(cells.every((row) => !row.length || row.length === 36 || row.length === 32))
})

test("班表編輯 names the unit, leaves the day out of the headcount and out of the hours planned here", () => {
  assert.equal(rosterEntrySummary(former(1, D), [shift(9, "D", "work", [420, 900])]), "門診組的 D · 08:00–16:00")
  assert.equal(rosterEntrySummary(former(4, R), [R]), "門診組的R 班")
  const days = groupRosterDays([former(1, D), day(2, 1, D)])
  assert.equal(workingCount([{ employeeId: 1 }, { employeeId: 2 }], days, date(1)), 1)
  const room = { code: "AL" as const, availableMinutes: 480, employeeId: 1, month, today: "2027-02-01", dates: [date(9)], away: () => false }
  assert.equal(leaveRoom({ ...room, loaded: [former(3, AL)], current: [] }).minutes, 480)
  assert.equal(sheetBase(sheet()).get(1)?.size, 4)
})
