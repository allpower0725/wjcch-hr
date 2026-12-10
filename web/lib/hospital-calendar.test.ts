import assert from "node:assert/strict"
import test from "node:test"

import { calendarDayLabel, calendarSeason, dateRangeLabel, holidayFieldErrors, holidayRuns, holidayTheme,
  initialCalendarDate, monthAgenda, monthStats, parseCalendarRequest, validCalendarDate, validCalendarMonth, yearStats,
  type CalendarEntry, type CalendarOverview } from "./hospital-calendar"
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
  assert.deepEqual(parseCalendarRequest({ action: "read", month: "2028-01" }), { action: "read", month: "2028-01" })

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
    { action: "read", month: "2051-01" },
  ]
  for (const value of rejected) assert.equal(parseCalendarRequest(value), undefined, JSON.stringify(value))
})

const drill: CalendarEntry = {
  id: 9, kind: "event", title: "消防演練", startDate: "2027-02-04", endDate: "2027-02-04", startTime: "14:00",
  endTime: "16:00", location: "大禮堂", content: null,
}
const notice: CalendarEntry = {
  id: 10, kind: "announcement", title: "春節門診公告", startDate: "2027-01-25", endDate: "2027-02-10", startTime: null,
  endTime: null, location: null, content: "春節期間門診時間調整。",
}

test("預設選取的日期", () => {
  assert.equal(initialCalendarDate("2027-02", "2027-02-14"), "2027-02-14")
  assert.equal(initialCalendarDate("2027-02", "2026-12-10"), "2027-02-01")
  assert.equal(initialCalendarDate("2027-02", "2026-12-10", "2027-02-28"), "2027-02-28")
  assert.equal(initialCalendarDate("2027-02", "2027-02-14", "2027-03-01"), "2027-02-14")
})

test("日期的可讀名稱", () => {
  assert.equal(calendarDayLabel("2027-02-04", { holiday: "小年夜", events: 1, announcements: 0 }),
    "2 月 4 日 星期四，農曆十二月廿八，立春，節日小年夜，1 項活動")
  assert.equal(calendarDayLabel("2027-02-09", { events: 0, announcements: 2 }), "2 月 9 日 星期二，農曆正月初四，2 則公告")
  assert.equal(calendarDayLabel("2027-03-03", { events: 0, announcements: 0 }), "3 月 3 日 星期三，農曆正月廿六")
})

test("節日圖示", () => {
  assert.deepEqual(["小年夜", "除夕", "春節初二", "端午節", "中秋節、教師節", "清明節", "兒童節", "教師節", "國慶日",
    "開國紀念日", "和平紀念日", "院慶"].map(holidayTheme),
  ["lantern", "lantern", "lantern", "boat", "moon", "willow", "pinwheel", "book", "fireworks", "fireworks", "general", "general"])
})

test("日期區間文字", () => {
  assert.equal(dateRangeLabel("2027-02-28", "2027-02-28"), "2/28")
  assert.equal(dateRangeLabel("2027-02-04", "2027-02-08"), "2/4–2/8")
  assert.equal(dateRangeLabel("2027-12-30", "2028-01-02"), "2027/12/30–2028/1/2")
})

test("本月事項依日期排列，連續節日合併，跨月事項列入", () => {
  const overview: CalendarOverview = {
    month: "2027-02", today: "2026-12-10", canEdit: false, entries: [drill, notice],
    holidays: nationalHolidays(2027).map((item, index) => ({ id: index + 1, ...item })),
  }
  assert.deepEqual(monthAgenda(overview).map((item) => [item.kind, item.start, item.end, item.label]), [
    ["announcement", "2027-01-25", "2027-02-10", "春節門診公告"],
    ["holiday", "2027-02-04", "2027-02-08", "小年夜至春節初三"],
    ["event", "2027-02-04", "2027-02-04", "消防演練"],
    ["holiday", "2027-02-28", "2027-02-28", "和平紀念日"],
  ])
  assert.deepEqual(monthAgenda({ ...overview, month: "2027-03", entries: [] }), [])
})
