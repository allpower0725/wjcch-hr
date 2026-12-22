import assert from "node:assert/strict"
import test from "node:test"

import type { AttendanceDay, AttendanceShift } from "./attendance"
import { featureForPath, unitAttendanceFeature } from "./features"
import { dayHeadline, dayRange, earliestSync, groupDay, parseUnitAttendanceQuery, rowBadges, unitAttendanceHref,
  type UnitAttendancePerson } from "./unit-attendance"

const date = "2026-12-22"
const at = (time: string) => `${date}T${time}:00+08:00`
const segments = [{ start: at("08:00"), end: at("17:00") }]
let number = 0

function shift(changes: Partial<AttendanceShift> = {}): AttendanceShift {
  return { kind: "work", code: "A", name: "A 班", segments, start: at("08:00"), end: at("17:00"), phase: "closed",
    in: { state: "ok", at: at("07:50") }, out: { state: "ok", at: at("17:05") }, ...changes }
}

function person(day?: Partial<AttendanceDay>, changes: Partial<UnitAttendancePerson> = {}): UnitAttendancePerson {
  number += 1
  return { employeeId: number, employeeNo: `P${String(number).padStart(3, "0")}`, name: `合成${number}`, unitId: 5, unit: "病房組",
    jobTitle: null, onLeave: false, rostered: true, longLeaves: [], hasAccount: true, exempt: false,
    syncedAt: "2026-12-22T18:00:00+08:00", days: day ? [{ date, punches: [], ...day }] : [], ...changes }
}

const names = (rows: { person: UnitAttendancePerson }[]) => rows.map((row) => row.person.employeeId)
const labels = (someone: UnitAttendancePerson) => {
  const { attention, working, away } = groupDay([someone], date)
  return rowBadges([...attention, ...working, ...away][0]).map((badge) => badge.label)
}

test("missing punches come first, then late arrivals, then early leaves, each by employee number", () => {
  const early = person({ shift: shift({ out: { state: "early", at: at("16:30"), minutes: 30 } }) })
  const late = person({ shift: shift({ in: { state: "late", at: at("08:12"), minutes: 12 } }) })
  const missing = person({ shift: shift({ out: { state: "missing" } }) })
  const both = person({ shift: shift({ in: { state: "late", at: at("08:01"), minutes: 1 }, out: { state: "missing" } }) })
  const fine = person({ shift: shift() })
  const day = groupDay([early, late, missing, both, fine], date)
  assert.deepEqual(names(day.attention), [missing, both, late, early].map((item) => item.employeeId))
  assert.deepEqual(names(day.working), [fine.employeeId])
  assert.deepEqual(day.counts, { attention: 4, working: 5, off: 0, unrostered: 0, missing: 2, late: 2, early: 1 })
})

test("staff who need not punch, leave and shifts still going on need no attention", () => {
  const exempt = person({ shift: { kind: "work", code: "A", segments } }, { exempt: true })
  const asked = person({ shift: shift({ in: { state: "missing" }, out: { state: "missing" },
    leave: { pending: { caseIds: ["9"], whole: true } } }) })
  const approved = person({ shift: shift({ in: undefined, out: undefined,
    leave: { approved: { minutes: 480, whole: true, types: ["annual"] } } }) })
  const open = person({ shift: shift({ phase: "open", out: { state: "pending" } }) })
  const syncing = person({ shift: shift({ phase: "syncing", out: { state: "syncing" } }) })
  const day = groupDay([exempt, asked, approved, open, syncing], date)
  assert.deepEqual(names(day.attention), [])
  assert.deepEqual(names(day.working), [exempt, open, syncing].map((item) => item.employeeId))
  assert.deepEqual(names(day.away), [asked, approved].map((item) => item.employeeId))
  assert.deepEqual([day.counts.working, day.counts.off], [3, 2])
  assert.deepEqual(labels(exempt), ["免打卡"])
  assert.deepEqual(labels(asked), ["請假簽核中"])
  assert.deepEqual(labels(open), ["進行中"])
  assert.deepEqual(labels(syncing), ["打卡資料同步中"])
})

test("a month without an effective roster is not a day off", () => {
  const unrostered = person({ punches: [{ at: at("07:58"), role: "extra" }] }, { rostered: false })
  const free = person()
  const off = person({ shift: { kind: "off", code: "R", name: "一般休假" } })
  const unpaid = person(undefined, { rostered: false, onLeave: true })
  const long = person(undefined, { rostered: false })
  long.longLeaves = [{ employeeId: long.employeeId, first: date, last: date, type: "maternity" }]
  const day = groupDay([unrostered, free, off, unpaid, long], date)
  assert.deepEqual([day.counts.off, day.counts.unrostered, day.counts.working, day.counts.attention], [4, 1, 0, 0])
  // Those without a roster come last, so days off are not lost among them.
  assert.deepEqual(names(day.away), [free, off, unpaid, long, unrostered].map((item) => item.employeeId))
  assert.deepEqual(labels(unrostered), ["班表未生效"])
  assert.deepEqual(labels(free), ["未排班"])
  assert.deepEqual(labels(off), ["休假"])
  assert.deepEqual(labels(unpaid), ["留職停薪"])
  assert.match(labels(long)[0], /^長假/)
  assert.equal(day.away.at(-1)?.day.punches.length, 1)
})

test("a person without a punch account is marked and never short of punches", () => {
  const none = { state: "no_account" } as const
  const closed = person({ shift: shift({ in: none, out: none }) }, { hasAccount: false, syncedAt: null })
  const coming = person({ shift: shift({ phase: "upcoming", in: { state: "pending" }, out: { state: "pending" } }) },
    { hasAccount: false, syncedAt: null })
  assert.deepEqual(labels(closed), ["未設定打卡帳號"])
  assert.deepEqual(labels(coming), ["尚未開始", "未設定打卡帳號"])
  assert.equal(groupDay([closed, coming], date).counts.attention, 0)
})

test("the data is as fresh as the person's whose device reported longest ago", () => {
  assert.equal(earliestSync([]), null)
  assert.equal(earliestSync([person(undefined, { syncedAt: null })]), null)
  assert.equal(earliestSync([person(), person(undefined, { syncedAt: "2026-12-22T16:10:00+08:00" }), person(undefined, { syncedAt: null })]),
    "2026-12-22T16:10:00+08:00")
})

test("the address keeps the unit and the day while a person is open", () => {
  assert.equal(unitAttendanceHref({}), "/unit-attendance")
  assert.equal(unitAttendanceHref({ unit: 5, date }), `/unit-attendance?unit=5&date=${date}`)
  assert.equal(unitAttendanceHref({ unit: null, date, person: 7, month: "2026-11" }),
    `/unit-attendance?date=${date}&person=7&month=2026-11`)
})

test("only whole numbers, real dates and real months are read from the address", () => {
  assert.deepEqual(parseUnitAttendanceQuery({}, date), { unit: null, date, person: null, month: "2026-12" })
  assert.deepEqual(parseUnitAttendanceQuery({ unit: "5", date: "2026-11-30", person: "7" }, date),
    { unit: 5, date: "2026-11-30", person: 7, month: "2026-11" })
  assert.deepEqual(parseUnitAttendanceQuery({ date: "2026-11-30", person: "7", month: "2026-10" }, date)?.month, "2026-10")
  for (const query of [{ unit: "0" }, { unit: "x" }, { unit: ["1", "2"] }, { unit: "2147483648" }, { date: "2026-02-30" },
    { date: "" }, { person: "1.5" }, { person: "7", month: "2026-13" }]) {
    assert.equal(parseUnitAttendanceQuery(query, date), undefined, JSON.stringify(query))
  }
})

test("days can be turned from the first month to the end of the last one", () => {
  const range = { firstMonth: "2026-06", lastMonth: "2026-12" }
  assert.deepEqual(dayRange(range), { min: "2026-06-01", max: "2026-12-31" })
  assert.equal(dayHeadline(date, date), "今天")
  assert.equal(dayHeadline("2026-12-21", date), "昨天")
  assert.equal(dayHeadline("2026-12-23", date), "明天")
  assert.equal(dayHeadline("2026-12-01", date), null)
})

test("單位出勤 is a management service", () => {
  assert.equal(featureForPath("/unit-attendance"), unitAttendanceFeature)
  assert.deepEqual([unitAttendanceFeature.title, unitAttendanceFeature.group], ["單位出勤", "management"])
})
