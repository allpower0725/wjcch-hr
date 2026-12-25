import assert from "node:assert/strict"
import test from "node:test"
import type { ReviewMonth } from "./roster-approval"
import { reviewDetail, reviewSheet, reviewStatus, usedShifts } from "./roster-review"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import { blankDates, differences, sheetRows } from "./unit-sheet"

const month = "2026-12"
const off = (employeeId: number, date: string, code = "OFF"): RosterDay => ({ employeeId, date, code, note: null, kind: "off", segments: [] })
const work = (employeeId: number, date: string, code: string, start: string, end: string): RosterDay => ({ employeeId, date, code, note: null,
  kind: "work", segments: [{ start, end, startNextDay: false, endNextDay: false }] })
const person = (employeeId: number, status: ReviewMonth["people"][number]["status"]): ReviewMonth["people"][number] => ({
  employeeId, employeeNo: `T${employeeId}`, name: `合成員工${employeeId}`, jobTitle: null, status,
  annualLeave: { set: true, openMinutes: 960 }, compLeave: { set: false, openMinutes: 0 },
})
const shift = (id: number, code: string, kind: RosterShiftType["kind"], selectable = true): RosterShiftType => ({
  id, code, name: code, note: null, kind, legacy: false, departmentId: null, selectable, defaults: kind === "off" ? [] : [{ start: 480, end: 960 }],
})

test("a case's changes are marked against the roster before it", () => {
  const [kept, moved, added] = [off(1, "2026-12-01"), work(1, "2026-12-02", "E", "16:00", "23:00"), off(1, "2026-12-03")]
  const sheet = reviewSheet({ caseId: "9", people: [person(1, "submitted"), person(2, "submitted")], days: [kept, moved, added], changes: [
    { employeeId: 1, date: "2026-12-02", before: work(1, "2026-12-02", "D", "08:00", "16:00"), after: moved },
    { employeeId: 1, date: "2026-12-03", before: null, after: added },
    { employeeId: 1, date: "2026-12-04", before: off(1, "2026-12-04"), after: null },
  ] })
  const changed = differences(sheet.people, sheet.reference, sheet.rows, month)
  assert.deepEqual(changed.map((item) => [item.person.employeeId, item.days.map((day) => [day.date, day.before?.code, day.after?.code])]), [
    [1, [["2026-12-02", "D", "E"], ["2026-12-03", undefined, "OFF"], ["2026-12-04", "OFF", undefined]]]])
  // Someone the case has no days of still has a row, all of it blank.
  assert.equal(blankDates(sheet.rows.get(2)!, 2, month, null).length, 31)
})

test("only who has not sent stands out", () => {
  const people = [person(1, "draft"), person(2, "submitted"), person(3, "returned"), person(4, "effective"), person(5, "leave")]
  const sources = (caseId: string | null) => reviewSheet({ caseId, people, days: [], changes: [] }).people.map((item) => item.source)
  assert.deepEqual(sources(null), ["none", "member", "none", "effective", "none"])
  assert.deepEqual(sources("9"), ["none", "case", "case", "case", "case"])
})

test("a roster given back is blank until it is sent again, as in 全單位排班", () => {
  const days = [off(1, "2026-12-01"), off(2, "2026-12-01")]
  const people = [person(1, "returned"), person(2, "submitted")]
  const filled = (caseId: string | null) => [...reviewSheet({ caseId, people, days, changes: [] }).rows].map(([id, row]) => [id, row.size])
  assert.deepEqual(filled(null), [[1, 0], [2, 1]])
  assert.deepEqual(filled("9"), [[1, 1], [2, 1]])
})

test("the cards are the shifts someone has", () => {
  const shifts = [shift(1, "D", "work"), shift(2, "E", "work"), shift(3, "OLD", "work", false), shift(4, "DUTY", "duty"), shift(5, "D2", "duty"),
    shift(6, "OFF", "off"), shift(7, "AL", "off")]
  const rows = sheetRows([{ ...work(1, "2026-12-01", "D", "08:00", "16:00"), duty: { code: "DUTY", shiftId: 4, start: 960, end: 1440 } },
    { ...work(2, "2026-12-01", "OLD", "08:00", "16:00"), shiftId: 3 }, off(2, "2026-12-02")])
  assert.deepEqual(usedShifts(rows, shifts).map((item) => item.code), ["D", "OLD", "DUTY", "OFF"])
})

test("the card of a case has a line of its own below", () => {
  const people = [{ status: "submitted" as const }, { status: "draft" as const }, { status: "leave" as const }]
  assert.equal(reviewDetail("submitted", people, "乙"), "等乙簽核")
  assert.equal(reviewDetail("submitted", people, undefined), "核准後才會生效")
  assert.equal(reviewDetail("ready", people, undefined), "同仁已送出 1／2 人")
  assert.equal(reviewDetail("effective", people, undefined), "出勤依此班表計算")
})

test("a case under review tells whether the roster it changes stays in force", () => {
  assert.deepEqual(["submitted", "returned", "withdrawn", "ready"].map((status) => reviewStatus(status, 3)),
    ["waiting", "returned", "taken", "unsent"].map((status) => ({ status, force: true })))
  assert.deepEqual(["effective", "superseded", "rejected"].map((status) => reviewStatus(status, 3)),
    ["live", "taken", "returned"].map((status) => ({ status, force: false })))
  assert.equal(reviewStatus("submitted", 0).force, false)
  assert.deepEqual(reviewStatus(undefined, 3), { status: undefined, force: false })
})
