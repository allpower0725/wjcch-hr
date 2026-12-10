import assert from "node:assert/strict"
import test from "node:test"

import { calendarSeason, holidayFieldErrors, holidayRuns, monthStats, parseCalendarRequest, validCalendarDate,
  validCalendarMonth, yearStats } from "./hospital-calendar"
import { nationalHolidays } from "./national-holidays"

const holidays2027 = nationalHolidays(2027).map((item) => item.date)

test("2027 年各月天數與工時等於院方行事曆", () => {
  const expected: [number, number, number, number, number][] = [
    // holidays, Sundays, Saturdays, days off, hours
    [1, 5, 5, 11, 160], [6, 4, 4, 14, 112], [0, 4, 4, 8, 184], [2, 4, 4, 10, 160], [1, 5, 5, 11, 160], [1, 4, 4, 9, 168],
    [0, 4, 5, 9, 176], [0, 5, 4, 9, 176], [2, 4, 4, 10, 160], [2, 5, 5, 12, 152], [0, 4, 4, 8, 176], [1, 4, 4, 9, 176],
  ]
  const year = yearStats(2027, holidays2027)
  expected.forEach(([holidays, sundays, saturdays, off, hours], index) => {
    const month = `2027-${String(index + 1).padStart(2, "0")}`
    const stats = monthStats(month, holidays2027)
    assert.deepEqual({ holidays: stats.holidays, sundays: stats.sundays, saturdays: stats.saturdays, off: stats.off, hours: stats.hours },
      { holidays, sundays, saturdays, off, hours }, month)
    assert.deepEqual(year.months[index], { month, ...stats })
  })
  assert.equal(year.total.days, 365)
  assert.equal(year.total.off, 120)
  assert.equal(year.total.hours, 1960)
})

test("節日落在週末仍另計一天", () => {
  // 2/6 is a Saturday and 2/7 and 2/28 are Sundays; each still counts as a holiday.
  assert.deepEqual(monthStats("2027-02", ["2027-02-06", "2027-02-07", "2027-02-28"]),
    { days: 28, holidays: 3, sundays: 4, saturdays: 4, off: 11, hours: 136 })
  // Holidays of other months do not count.
  assert.equal(monthStats("2027-03", holidays2027).holidays, 0)
})

test("月份、日期格式與範圍", () => {
  for (const month of ["2020-01", "2027-02", "2050-12"]) assert.equal(validCalendarMonth(month), true, month)
  for (const month of ["2019-12", "2051-01", "2027-13", "2027-00", "2027-2", 202702, undefined]) {
    assert.equal(validCalendarMonth(month), false, String(month))
  }
  for (const date of ["2020-01-01", "2028-02-29", "2050-12-31"]) assert.equal(validCalendarDate(date), true, date)
  for (const date of ["2019-12-31", "2051-01-01", "2027-02-29", "2027-02-30", "2027-2-3", "", null]) {
    assert.equal(validCalendarDate(date), false, String(date))
  }
})

test("季節插圖的月份", () => {
  assert.deepEqual(["01", "02", "04", "05", "07", "08", "10", "11", "12"].map((m) => calendarSeason(`2027-${m}`)),
    ["winter", "spring", "spring", "summer", "summer", "autumn", "autumn", "winter", "winter"])
})

test("連續的節日合併成一段", () => {
  const runs = holidayRuns(nationalHolidays(2027).filter((item) => item.date.startsWith("2027-02"))
    .map((item, index) => ({ id: index + 1, ...item })))
  assert.deepEqual(runs.map((run) => [run.start, run.end, run.label]), [
    ["2027-02-04", "2027-02-08", "小年夜至春節初三"],
    ["2027-02-28", "2027-02-28", "和平紀念日"],
  ])
  assert.equal(runs[0].holidays.length, 5)
})

test("節日欄位訊息", () => {
  assert.deepEqual(holidayFieldErrors({ title: "　端午節 ", startDate: "2027-06-09" }), {})
  assert.deepEqual(holidayFieldErrors({ title: "  ", startDate: "" }), { title: "請填寫節日名稱，最多 20 字。", startDate: "請選擇日期。" })
  assert.deepEqual(holidayFieldErrors({ title: "節".repeat(21), startDate: "2027-02-30" }),
    { title: "請填寫節日名稱，最多 20 字。", startDate: "請選擇日期。" })
  assert.deepEqual(holidayFieldErrors({ title: "節".repeat(20), startDate: "2051-01-01" }), { startDate: "日期須在 2020 至 2050 年之間。" })
})

test("解析變更請求", () => {
  assert.deepEqual(parseCalendarRequest({
    action: "save", month: "2027-02", entry: { id: null, revision: null, kind: "holiday", title: "　小年夜 ", startDate: "2027-02-04" },
  }), { action: "save", month: "2027-02", entry: { id: null, revision: null, kind: "holiday", title: "小年夜", startDate: "2027-02-04" } })
  assert.deepEqual(parseCalendarRequest({
    action: "save", month: "2027-02", entry: { id: 7, revision: 2, kind: "holiday", title: "除夕", startDate: "2027-02-05" },
  })?.action, "save")
  assert.deepEqual(parseCalendarRequest({ action: "delete", month: "2027-02", id: 7, revision: 2 }),
    { action: "delete", month: "2027-02", id: 7, revision: 2 })
  assert.deepEqual(parseCalendarRequest({ action: "importHolidays", month: "2027-02", year: 2027 }),
    { action: "importHolidays", month: "2027-02", year: 2027 })

  const rejected: unknown[] = [
    null, [], { action: "unknown", month: "2027-02" },
    { action: "save", month: "2051-01", entry: { id: null, revision: null, kind: "holiday", title: "x", startDate: "2027-02-04" } },
    { action: "save", month: "2027-02", entry: { id: null, revision: null, kind: "holiday", title: "節".repeat(21), startDate: "2027-02-04" } },
    { action: "save", month: "2027-02", entry: { id: null, revision: null, kind: "holiday", title: "x", startDate: "2027-02-30" } },
    { action: "save", month: "2027-02", entry: { id: null, revision: null, kind: "event", title: "x", startDate: "2027-02-04" } },
    { action: "save", month: "2027-02", entry: { id: 1.5, revision: 1, kind: "holiday", title: "x", startDate: "2027-02-04" } },
    { action: "save", month: "2027-02", entry: { id: 1, revision: null, kind: "holiday", title: "x", startDate: "2027-02-04" } },
    { action: "delete", month: "2027-02", id: "7", revision: 1 },
    { action: "delete", month: "2027-02", id: 7, revision: 0 },
    { action: "importHolidays", month: "2027-02", year: 2051 },
    { action: "importHolidays", month: "2027-02", year: "2027" },
  ]
  for (const value of rejected) assert.equal(parseCalendarRequest(value), undefined, JSON.stringify(value))
})
