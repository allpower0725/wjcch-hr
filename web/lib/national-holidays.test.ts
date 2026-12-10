import assert from "node:assert/strict"
import test from "node:test"

import { nationalHolidays } from "./national-holidays"

test("預填 2027 年等於院方行事曆的 16 天", () => {
  assert.deepEqual(nationalHolidays(2027), [
    { date: "2027-01-01", title: "開國紀念日" },
    { date: "2027-02-04", title: "小年夜" },
    { date: "2027-02-05", title: "除夕" },
    { date: "2027-02-06", title: "春節初一" },
    { date: "2027-02-07", title: "春節初二" },
    { date: "2027-02-08", title: "春節初三" },
    { date: "2027-02-28", title: "和平紀念日" },
    { date: "2027-04-04", title: "兒童節" },
    { date: "2027-04-05", title: "清明節" },
    { date: "2027-05-01", title: "勞動節" },
    { date: "2027-06-09", title: "端午節" },
    { date: "2027-09-15", title: "中秋節" },
    { date: "2027-09-28", title: "教師節" },
    { date: "2027-10-10", title: "國慶日" },
    { date: "2027-10-25", title: "光復節" },
    { date: "2027-12-25", title: "行憲紀念日" },
  ])
})

test("兒童節與清明同日時改前一日，逢星期四改後一日", () => {
  const children = (year: number) => nationalHolidays(year).find((item) => item.title === "兒童節")?.date
  const qingming = (year: number) => nationalHolidays(year).find((item) => item.title === "清明節")?.date
  // 2024: both on Thursday 4/4, so Children's Day moves to Friday.
  assert.equal(qingming(2024), "2024-04-04")
  assert.equal(children(2024), "2024-04-05")
  // 2025: both on Friday 4/4, so Children's Day moves to Thursday.
  assert.equal(qingming(2025), "2025-04-04")
  assert.equal(children(2025), "2025-04-03")
})

test("除夕是農曆十二月的最後一天，可能是廿九或三十", () => {
  const eve = (year: number) => nationalHolidays(year).find((item) => item.title === "除夕")?.date
  assert.equal(eve(2027), "2027-02-05")
  assert.equal(eve(2026), "2026-02-16")
  assert.equal(eve(2025), "2025-01-28")
  assert.equal(nationalHolidays(2026).find((item) => item.title === "小年夜")?.date, "2026-02-15")
})

test("同一天的兩個節日合併成一筆", () => {
  // 2042: 中秋 falls on 9/28.
  const autumn = nationalHolidays(2042).filter((item) => item.date === "2042-09-28")
  assert.deepEqual(autumn, [{ date: "2042-09-28", title: "中秋節、教師節" }])
  assert.equal(nationalHolidays(2042).length, 15)
})

test("每年日期不重複且依序排列", () => {
  for (let year = 2020; year <= 2050; year++) {
    const dates = nationalHolidays(year).map((item) => item.date)
    assert.equal(dates.length, year === 2042 ? 15 : 16, String(year))
    assert.equal(new Set(dates).size, dates.length, String(year))
    assert.deepEqual(dates, [...dates].sort(), String(year))
    assert.ok(dates.every((date) => date.startsWith(`${year}-`)), String(year))
  }
})

test("資料範圍外無法預填", () => {
  assert.throws(() => nationalHolidays(2019), RangeError)
  assert.throws(() => nationalHolidays(2051), RangeError)
})
