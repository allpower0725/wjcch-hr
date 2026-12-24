import assert from "node:assert/strict"
import test from "node:test"
import {
  brokenRules, completeSetting, needLabels, onDuty, parseAutoSetting, plannableDates, settingIssue, shortages, shortageText,
  stretches, suggestedDaysOff, type AutoDay, type AutoFilled, type AutoInput, type AutoSetting, type AutoShift,
} from "./auto-roster"
import { autoModel } from "./auto-roster-model"
import { fillRoster as fill } from "./auto-roster-solver"
import { dateWeekday, monthDates, offsetDate, type MinuteRange } from "./roster-calendar"

const fillRoster = (from: AutoInput) => fill(from, undefined, 3)
const ranges = (...parts: [number, number][]): MinuteRange[] => parts.map(([start, end]) => ({ start: start * 60, end: end * 60 }))
const D: AutoShift = { code: "D", ranges: ranges([8, 16]) }
const E: AutoShift = { code: "E", ranges: ranges([16, 24]) }
const N: AutoShift = { code: "N", ranges: ranges([24, 32]) }
const A: AutoShift = { code: "A", ranges: ranges([8, 12], [13, 17]) }
const D8: AutoShift = { code: "D8", ranges: ranges([8, 20]) }
const shifts = [D, E, N, A, D8]
const month = "2027-03" // Starts on a Monday, 31 days.
const none = new Set<string>()
const every = (count: number) => needLabels.map(() => count)
const span = (start: number, end: number, need: number[]) => ({ start: start * 60, end: end * 60, need })
const date = (day: number) => offsetDate(`${month}-01`, day - 1)
const day = (employeeId: number, on: string, shift: AutoShift | string): AutoDay =>
  typeof shift === "string" ? { employeeId, date: on, code: shift, ranges: [] } : { employeeId, date: on, ...shift }
const unit = (people: number, more: Partial<AutoSetting> = {}): AutoSetting => ({
  spans: [span(0, 8, every(1)), span(8, 16, every(2)), span(16, 24, every(1))], maxRun: 5, minRest: 660,
  people: Array.from({ length: people }, (_, index) => ({ employeeId: index + 1, mode: "rotate", codes: ["D", "E", "N"] })), ...more,
})
const input = (setting: AutoSetting, planned: AutoDay[] = [], more: Partial<AutoInput["people"][number]> = {}): AutoInput => ({
  month, setting, shifts, holidays: none,
  people: setting.people.map(({ employeeId }) => {
    const row = new Map(planned.filter((item) => item.employeeId === employeeId).map((item) => [item.date, item]))
    return { employeeId, daysOff: 8, row, open: monthDates(month).filter((item) => !row.has(item)), past: {}, ...more }
  }),
})
const planOf = (filled: AutoFilled[] | null, employeeId: number) => new Map(filled?.filter((cell) => cell.employeeId === employeeId).map((cell) => [cell.date, cell.code]))
const rowsOf = (from: AutoInput, filled: AutoFilled[] | null) => from.people.map((person) => new Map<string, MinuteRange[]>([
  ...[...person.row].filter(([, item]) => item.ranges.length).map(([on, item]) => [on, item.ranges] as const),
  ...[...planOf(filled, person.employeeId)].flatMap(([on, code]) => { const shift = shifts.find((item) => item.code === code); return shift ? [[on, shift.ranges] as const] : [] }),
]))

test("a break under three hours does not take someone off duty, a longer one does", () => {
  assert.deepEqual(onDuty(A.ranges), ranges([8, 17]))
  assert.deepEqual(onDuty(ranges([8, 12], [17, 21])), ranges([8, 12], [17, 21]))
  assert.deepEqual(onDuty(ranges([8, 12], [15, 21])), ranges([8, 12], [15, 21]))
  assert.deepEqual(stretches(ranges([8, 20])[0], [A.ranges, N.ranges]), ranges([8, 17], [17, 20]))
})

test("a span is short by the fewest people on at once, nights of the day before included", () => {
  const setting = { spans: [span(0, 8, every(1)), span(8, 20, every(2))] }
  const rows = [new Map([[date(1), N.ranges], [date(3), D8.ranges]]), new Map([[date(3), D.ranges]])]
  const found = shortages(rows, setting, month, none).filter((item) => item.date <= date(3))
  assert.deepEqual(found.map(({ date: on, start, missing }) => [on.slice(8), start / 60, missing]),
    [["01", 8, 2], ["02", 8, 2], ["03", 0, 1], ["03", 8, 1]])
  assert.equal(shortageText(found[0]), "3/1 08–20 少 2 人")
  // With the last night of the month before known, the first is counted as well.
  rows[0].set(offsetDate(date(1), -1), D.ranges)
  assert.equal(shortages(rows, setting, month, none)[0].start, 0)
})

test("weekdays, weekends and holidays each have their own headcount", () => {
  const setting = { spans: [span(8, 16, [1, 1, 1, 1, 1, 0, 0, 0])] }
  const found = shortages([new Map()], setting, month, new Set([date(2)]))
  assert.equal(found.length, 22)
  assert.ok(found.every((item) => dateWeekday(item.date) % 6 !== 0 && item.date !== date(2)))
})

test("a month is filled within the rules, everyone's days off kept", async () => {
  const from = input(unit(7))
  const { filled, status } = await fillRoster(from)
  assert.ok(filled, status)
  assert.equal(filled.length, 7 * 31)
  assert.deepEqual(brokenRules(from, filled), [])
  for (const { employeeId } of from.people) {
    assert.ok([...planOf(filled, employeeId).values()].filter((code) => code === "R").length >= 8)
  }
})

// The next two are small enough to be solved to the end however busy the computer is: how good a plan cut short by the clock is differs.
test("nothing is short where there are people enough", async () => {
  const from = input(unit(5, { spans: [span(0, 8, every(1)), span(8, 16, every(2))], people: [1, 2, 3, 4, 5].map((employeeId) =>
    ({ employeeId, mode: "rotate", codes: ["D", "N"] })) }))
  const { filled, status } = await fill(from)
  assert.equal(status, "Optimal")
  assert.deepEqual(shortages(rowsOf(from, filled), from.setting, month, none), [])
})

test("nights are shared", async () => {
  const from = input(unit(4, { spans: [span(0, 8, every(1)), span(8, 16, every(1))], people: [1, 2, 3, 4].map((employeeId) =>
    ({ employeeId, mode: "rotate", codes: ["D", "N"] })) }), [], { daysOff: 15 })
  const { filled, status } = await fill(from)
  assert.equal(status, "Optimal")
  const nights = from.people.map(({ employeeId }) => [...planOf(filled, employeeId).values()].filter((code) => code === "N").length)
  assert.ok(Math.max(...nights) <= 9, `${nights}`)
})

test("days planned already stay, and the month before counts towards rest and runs", async () => {
  const before = offsetDate(date(1), -1)
  const planned = [
    ...[4, 3, 2, 1, 0].map((back) => day(1, offsetDate(before, -back), D)),
    day(2, before, E), day(3, date(10), "RQ"), day(3, date(11), "AL"), day(4, date(10), E),
  ]
  const from = input(unit(7), planned)
  const { filled } = await fillRoster(from)
  assert.ok(filled)
  assert.equal(planOf(filled, 1).get(date(1)), "R")
  assert.notEqual(planOf(filled, 2).get(date(1)), "D")
  assert.equal(planOf(filled, 3).has(date(10)) || planOf(filled, 3).has(date(11)) || planOf(filled, 4).has(date(10)), false)
  assert.notEqual(planOf(filled, 4).get(date(11)), "D")
  // 預約休 is one of the days off, 特休 is not.
  assert.equal([...planOf(filled, 3).values()].filter((code) => code === "R").length, 7)
})

test("cells that break a rule themselves do not stop the rest", async () => {
  const planned = [...Array.from({ length: 8 }, (_, index) => day(1, date(index + 1), D)), day(2, date(3), E), day(2, date(4), D)]
  const from = input(unit(7), planned)
  const { filled } = await fillRoster(from)
  assert.ok(filled)
  assert.equal(planOf(filled, 1).get(date(9)), "R")
})

test("a fixed shift fills weekdays, someone left out is not touched", async () => {
  const setting = unit(6)
  setting.people[4] = { employeeId: 5, mode: "fixed", codes: ["A"] }
  setting.people[5] = { employeeId: 6, mode: "skip", codes: ["D"] }
  const from = { ...input(setting), holidays: new Set([date(3)]) }
  const { filled } = await fillRoster(from)
  const plan = planOf(filled, 5)
  assert.deepEqual([1, 3, 6, 7, 8].map((on) => plan.get(date(on))), ["A", "R", "R", "R", "A"])
  assert.equal(planOf(filled, 6).size, 0)
  // Nobody to choose for still gives a plan.
  const alone = await fillRoster(input({ ...setting, people: [setting.people[4]] }))
  assert.equal(alone.filled?.length, 31)
})

test("too few people leave gaps instead of breaking rules, and nobody comes in where nobody is needed", async () => {
  const from = input(unit(3))
  const { filled } = await fillRoster(from)
  assert.ok(filled)
  assert.ok(shortages(rowsOf(from, filled), from.setting, month, none).length > 0)
  const weekdays = unit(3, { spans: [span(8, 16, [2, 2, 2, 2, 2, 0, 0, 0])] })
  weekdays.people.forEach((person) => { person.codes = ["D"] })
  const closed = await fillRoster(input(weekdays))
  assert.ok(closed.filled?.every((cell) => cell.code === "R" || dateWeekday(cell.date) % 6 !== 0))
})

test("a plan that breaks a rule is told apart", () => {
  const setting = unit(1)
  const from = input(setting, [day(1, date(2), "RQ")], { daysOff: 1 })
  const broken = (...cells: [number, string][]) => brokenRules(from, cells.map(([on, code]) => ({ employeeId: 1, date: date(on), code }))).map((text) => text.split(" ").at(-1))
  assert.deepEqual(broken([3, "D"]), [])
  assert.deepEqual(broken([2, "D"]), ["off", "taken"])
  assert.deepEqual(broken([3, "A"]), ["shift"])
  assert.deepEqual(broken([3, "E"], [4, "D"]), ["rest", "rest"])
  assert.equal(broken([3, "D"], [4, "D"], [5, "D"], [6, "D"], [7, "D"], [8, "D"]).length, 6)
})

test("nothing to choose needs no calculation", () => {
  assert.equal(autoModel(input(unit(2), [], { open: [] })).text, "")
})

test("a setting is suggested from the rosters so far", () => {
  const dates = [...monthDates("2027-01"), ...monthDates("2027-02")]
  const history = dates.flatMap((on, index) => {
    const weekend = dateWeekday(on) % 6 === 0
    return [day(1, on, weekend ? "R" : A), day(2, on, index % 6 < 4 ? D : "R"), day(3, on, index % 6 < 4 ? "R" : D), day(4, on, index % 6 < 5 ? N : "R"), day(5, on, index % 6 < 5 ? "R" : N)]
  })
  const { setting, suggested } = completeSetting(null, [1, 2, 3, 4, 5, 6], shifts, history, none)
  assert.equal(suggested, true)
  assert.deepEqual(setting.people.map((person) => [person.mode, person.codes.join()]),
    [["fixed", "A"], ["rotate", "D"], ["rotate", "D"], ["rotate", "N"], ["rotate", "N"], ["rotate", ""]])
  assert.deepEqual(setting.spans.map((item) => [item.start / 60, item.end / 60, item.need.join("")]), [[0, 8, "11111111"], [8, 16, "22222111"]])
  assert.deepEqual([setting.maxRun, setting.minRest], [5, 660])
  assert.equal(settingIssue(setting), undefined)

  // What was set stays; newcomers are filled in, people who left and shifts no longer used are not.
  const saved: AutoSetting = { ...setting, maxRun: 4, people: [{ employeeId: 2, mode: "skip", codes: ["OLD", "D"] }, { employeeId: 9, mode: "rotate", codes: ["D"] }] }
  const kept = completeSetting(saved, [1, 2], shifts, history, none)
  assert.equal(kept.suggested, false)
  assert.equal(kept.setting.maxRun, 4)
  assert.deepEqual(kept.setting.people, [{ employeeId: 1, mode: "fixed", codes: ["A"] }, { employeeId: 2, mode: "skip", codes: ["D"] }])
})

test("a unit without rosters starts from its shifts and has to fill in the headcount", () => {
  const { setting } = completeSetting(null, [1], [D, E], [], none)
  assert.deepEqual(setting.spans.map((item) => [item.start / 60, item.end / 60]), [[0, 8], [8, 16], [16, 24]])
  assert.equal(settingIssue(setting), "請填寫各時段需要的人數。")
})

test("days off follow the days someone is there", () => {
  const dates = plannableDates(month, { from: date(11), to: null }, (on) => on >= date(30))
  assert.equal(dates.length, 19)
  assert.equal(suggestedDaysOff(9, 19, 31), 6)
  assert.equal(suggestedDaysOff(9, 31, 31), 9)
  assert.equal(plannableDates(month, undefined, () => false).length, 31)
})

test("a setting from a request is checked", () => {
  const good = unit(2)
  assert.deepEqual(parseAutoSetting(structuredClone(good)), good)
  const wrong: ((setting: AutoSetting) => void)[] = [
    (setting) => { setting.spans = [] },
    (setting) => { setting.spans[0].end = 540 },
    (setting) => { setting.spans[1].end = setting.spans[1].start },
    (setting) => { setting.spans[0].need = [1] },
    (setting) => { setting.spans[0].need[0] = -1 },
    (setting) => { setting.spans.forEach((item) => { item.need = every(0) }) },
    (setting) => { setting.maxRun = 0 },
    (setting) => { setting.minRest = 1441 },
    (setting) => { setting.people[1].employeeId = 1 },
    (setting) => { setting.people[0].codes = ["d"] },
    (setting) => { (setting.people[0] as { mode: string }).mode = "toString" },
  ]
  for (const change of wrong) {
    const setting = structuredClone(good)
    change(setting)
    assert.equal(parseAutoSetting(setting), undefined, String(change))
  }
  for (const value of [null, [], {}, "x"]) assert.equal(parseAutoSetting(value), undefined)
})
