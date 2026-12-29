import assert from "node:assert/strict"
import test from "node:test"
import { sheetReminders, sheetRules, tightNotices, tightShifts, type RulesRead, type SheetRules } from "./roster-reminders"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import { sheetRows, shiftEntry, type SheetPerson, type UnitSheet } from "./unit-sheet"

const shift = (id: number, code: string, kind: "work" | "off", ...defaults: [number, number][]) => ({
  id, code, name: `${code} 班`, kind, selectable: true, defaults: defaults.map(([start, end]) => ({ start, end })),
}) as unknown as RosterShiftType
const D = shift(1, "D", "work", [480, 960])
const E = shift(2, "E", "work", [960, 1440])
const N = shift(3, "N", "work", [1440, 1920])
const R = shift(4, "R", "off")
const AL = shift(5, "AL", "off")
const shifts = [D, E, N, R, AL]
const month = "2027-03"
const date = (day: number) => `${month}-${String(day).padStart(2, "0")}`
const day = (employeeId: number, on: string, type: RosterShiftType): RosterDay => ({ employeeId, date: on, ...shiftEntry(type) }) as RosterDay
const days = (employeeId: number, type: RosterShiftType, first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => day(employeeId, date(first + index), type))
const person = (employeeId: number): SheetPerson => ({ employeeId, employeeNo: `T${employeeId}`, name: `合成${employeeId}`, source: "member", key: "k",
  status: "submitted", annualLeave: {}, compLeave: {} })
const people = [person(1), person(2)]
const sheet = (more: Partial<UnitSheet> = {}) => ({ month, before: [], leaveDays: [], wholeLeaveDays: [], longLeaves: null, shifts, ...more }) as
  Pick<UnitSheet, "month" | "before" | "leaveDays" | "wholeLeaveDays" | "longLeaves" | "shifts">
const rowsOf = (list: RosterDay[]) => { const rows = sheetRows(list); return new Map(people.map(({ employeeId }) => [employeeId, rows.get(employeeId) ?? new Map()])) }
const limits = { maxRun: 5, minRest: 660 }
const rules = (more: Partial<SheetRules> = {}): SheetRules => ({ ...limits, spans: null, daysOff: {}, worked: {}, ...more })
const daytime = [{ start: 480, end: 960, need: [1, 1, 1, 1, 1, 1, 1, 1] }]
const none = new Set<string>()
const told = (list: RosterDay[], own: Partial<SheetRules>, more: Partial<Parameters<typeof sheetReminders>[0]> = {}) =>
  sheetReminders({ sheet: sheet(), people, rows: rowsOf(list), rules: rules(own), holidays: none, ...more })
const texts = (found: ReturnType<typeof sheetReminders>) => found.list.map((item) => item.full)

test("too many days in a row are told once, from the first of them", () => {
  const runs = (list: RosterDay[], worked = 0, more = {}) => tightShifts(1, rowsOf(list).get(1)!, sheet(more), limits, worked).runs
  assert.deepEqual(runs(days(1, D, 3, 7)), [])
  assert.deepEqual(runs(days(1, D, 3, 8)), [{ from: date(3), to: date(8), days: 6 }])
  // The end of the month before counts, also when the month begins with a day off.
  assert.deepEqual(runs(days(1, D, 1, 2), 4), [{ from: "2027-02-25", to: date(2), days: 6 }])
  assert.deepEqual(runs(days(1, D, 2, 3), 4), [])
  assert.deepEqual(runs(days(1, D, 26, 31)), [{ from: date(26), to: date(31), days: 6 }])
  // A day off, leave of the whole shift and 長假 each break it.
  assert.deepEqual(runs([...days(1, D, 3, 5), day(1, date(6), R), ...days(1, D, 7, 9)]), [])
  assert.deepEqual(runs(days(1, D, 3, 8), 0, { wholeLeaveDays: [{ employeeId: 1, date: date(5) }] }), [])
  assert.deepEqual(runs(days(1, D, 3, 8), 0, { longLeaves: [{ employeeId: 1, first: date(8), last: date(9) }] }), [])
})

test("too little rest is told between a day and the next, also from the month before", () => {
  const rests = (list: RosterDay[], before: RosterDay[] = [], minRest = 660) =>
    tightShifts(1, rowsOf(list).get(1)!, sheet({ before }), { maxRun: 31, minRest }).rests.map(({ from, to }) => [from, to])
  assert.deepEqual(rests([day(1, date(4), E), day(1, date(5), D)]), [[date(4), date(5)]])
  assert.deepEqual(rests([day(1, date(4), E), day(1, date(5), D)], [], 480), [])
  assert.deepEqual(rests([day(1, date(4), D), day(1, date(5), D)]), [])
  assert.deepEqual(rests([day(1, date(4), E), day(1, date(6), D)]), [])
  assert.deepEqual(rests([day(1, date(1), D)], [day(1, "2027-02-28", E)]), [["2027-02-28", date(1)]])
})

test("each of the days says what is the matter with it", () => {
  const list = [...days(1, D, 1, 4), day(1, date(5), E), day(1, date(6), D)]
  const notices = tightNotices(1, rowsOf(list).get(1)!, sheet(), limits)
  assert.deepEqual([...notices.keys()], [1, 2, 3, 4, 5, 6].map(date))
  assert.equal(notices.get(date(1)), "連續上班 6 天（3/1–3/6）")
  assert.equal(notices.get(date(6)), "連續上班 6 天（3/1–3/6），和 3/5 的班間隔不到 11 小時")
})

test("people count as missing only where the blank days cannot make up for it", () => {
  const list = [...days(1, D, 1, 3), ...days(2, R, 1, 31)]
  // The first person's later days are blank and could still be worked.
  assert.deepEqual([...told(list, { spans: daytime }).short.keys()], [])
  const settled = told(list, { spans: daytime }, { settled: true })
  assert.equal(settled.short.size, 28)
  assert.deepEqual([settled.list[0].title, settled.list[0].detail, settled.list[0].list?.length], ["人力不足", "28 處", 28])
  assert.equal(told(list, { spans: daytime }, { filled: true }).short.size, 28)
  // An evening counts once however its hours are split.
  const split = [{ start: 480, end: 720, need: Array(8).fill(1) }, { start: 720, end: 960, need: Array(8).fill(1) }]
  assert.deepEqual(texts(told(days(1, D, 1, 30), { spans: split, maxRun: 31 }, { settled: true })), ["人力不足：3/31 08–16 少 1 人"])
  // Two are needed and one is left to come; someone with nothing planned all month is not waited for.
  const two = [{ ...daytime[0], need: Array(8).fill(2) }]
  assert.equal(told(list, { spans: two }).short.get(`0/${date(1)}`), "3/1 08–16 少 1 人")
  assert.equal(told(days(1, D, 1, 31), { spans: two }).short.size, 31)
  // Whoever is blank the day before could have the night that lasts into the next.
  const night = [{ start: 0, end: 480, need: Array(8).fill(1) }]
  const off = [...days(1, R, 1, 9), ...days(1, R, 11, 31)]
  assert.deepEqual([date(10), date(11), date(12)].map((on) => told(off, { spans: night }).short.has(`2/${on}`)), [false, false, true])
  // A unit that never said, or no calendar to tell the holidays by.
  assert.equal(told(list, {}, { settled: true }).short.size, 0)
  assert.equal(told(list, { spans: daytime }, { settled: true, holidays: undefined }).short.size, 0)
})

test("days off are too few once the blank days would not do", () => {
  const list = [...days(1, R, 1, 5), ...days(1, D, 6, 29), day(2, date(1), R)]
  assert.deepEqual([...told(list, { daysOff: { 1: 8, 2: 9 } }).offGaps], [[1, -1]])
  assert.deepEqual([...told(list, { daysOff: { 1: 8, 2: 9 } }, { settled: true }).offGaps], [[1, -3], [2, -8]])
  assert.deepEqual([...told(list, { daysOff: { 1: 7 } }).offGaps], [])
  // 特休 is no 一般休假, and someone with nothing planned at all is not told of.
  assert.deepEqual([...told([...days(1, AL, 1, 8), ...days(1, D, 9, 31)], { daysOff: { 1: 8, 2: 8 } }, { settled: true }).offGaps], [[1, -8]])
})

test("the reminders come in one order, those to act on first", () => {
  const list = [...days(1, D, 1, 6), day(1, date(7), E), day(1, date(8), D), ...days(1, D, 10, 31), ...days(2, R, 1, 31)]
  const found = told(list, { spans: [{ ...daytime[0], need: Array(8).fill(1) }], daysOff: { 1: 9 } })
  assert.deepEqual(found.list.map(({ tone, about, title }) => [tone, about, title]), [["red", "人力", "人力不足"], ["red", "休假", "休假不足"],
    ["orange", "班次安排", "連續上班超過 5 天"], ["orange", "班次安排", "兩班間隔不到 11 小時"]])
  assert.equal(texts(found)[1], "休假不足：合成1 少 8 天")
  assert.equal(texts(found)[2], "連續上班超過 5 天：合成1 3/1–3/8、3/10–3/31")
  assert.equal(texts(found)[3], "兩班間隔不到 11 小時：合成1 3/7–3/8")
})

test("a month that is over reminds of 值班 alone", () => {
  const found = sheetReminders({ sheet: sheet(), people, rows: rowsOf(days(1, D, 1, 31)), rules: undefined, holidays: none, settled: true })
  assert.deepEqual([found.list, found.short.size, found.offGaps.size], [[], 0, 0])
})

const read = (more: Partial<RulesRead> = {}): RulesRead => ({ setting: null, employment: [1, 2].map((employeeId) => ({ employeeId, from: null, to: null })),
  daysOff: null, worked: { 1: 3 }, history: [], ...more })
const calendar = { daysOff: 9, holidays: [] }

test("a unit goes by its own setting, or by what its rosters show", () => {
  const setting = { spans: daytime, maxRun: 4, minRest: 600, people: [] }
  const own = sheetRules(read({ setting, history: null }), { month }, calendar)
  assert.deepEqual(own, { spans: daytime, maxRun: 4, minRest: 600, daysOff: { 1: 9, 2: 9 }, worked: { 1: 3 } })
  // Nothing before it: five days and eleven hours, and nobody knows how many people it needs.
  assert.deepEqual(sheetRules(read(), { month }, calendar), { spans: null, ...limits, daysOff: { 1: 9, 2: 9 }, worked: { 1: 3 } })
  const history = Array.from({ length: 28 }, (_, index): [number, string, number, number] =>
    [1, `2027-02-${String(index + 1).padStart(2, "0")}`, index % 2 ? 480 : 840, index % 2 ? 960 : 1290]).filter((_, index) => index % 7 !== 6)
  const shown = sheetRules(read({ history }), { month }, calendar)
  assert.deepEqual([shown.maxRun, shown.minRest], [6, 630])
})

test("the days off to have come from the last run, else from the calendar and the days someone is there", () => {
  const employment = [{ employeeId: 1, from: date(17), to: null }, { employeeId: 2, from: null, to: null }]
  assert.deepEqual(sheetRules(read({ employment }), { month }, calendar).daysOff, { 1: 4, 2: 9 })
  assert.deepEqual(sheetRules(read(), { month, longLeaves: [{ employeeId: 2, first: date(1), last: date(31) }] }, calendar).daysOff, { 1: 9, 2: 0 })
  assert.deepEqual(sheetRules(read({ daysOff: { 1: 10 } }), { month }, calendar).daysOff, { 1: 10, 2: 9 })
  assert.deepEqual(sheetRules(read(), { month }, null).daysOff, {})
})
