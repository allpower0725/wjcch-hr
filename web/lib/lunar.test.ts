import assert from "node:assert/strict"
import test from "node:test"

import { lunarCellText, lunarDate, lunarDateOf, lunarLabel, lunarNewYear, lunarRange, solarTerm } from "./lunar"

test("2027 年春節是 2 月 6 日，前一天是十二月廿九", () => {
  assert.equal(lunarNewYear(2027), "2027-02-06")
  assert.deepEqual(lunarDate("2027-02-05"), { month: 12, leap: false, day: 29 })
  assert.deepEqual(lunarDate("2027-02-06"), { month: 1, leap: false, day: 1 })
  assert.deepEqual(lunarDate("2027-03-07"), { month: 1, leap: false, day: 30 })
})

test("2027 年逐月初一與院方行事曆相同", () => {
  const starts: [string, number][] = [
    ["2027-01-08", 12], ["2027-02-06", 1], ["2027-03-08", 2], ["2027-04-07", 3], ["2027-05-06", 4], ["2027-06-05", 5],
    ["2027-07-04", 6], ["2027-08-02", 7], ["2027-09-01", 8], ["2027-09-30", 9], ["2027-10-29", 10], ["2027-11-28", 11],
    ["2027-12-28", 12],
  ]
  for (const [date, month] of starts) assert.deepEqual(lunarDate(date), { month, leap: false, day: 1 }, date)
  assert.equal(lunarDate("2027-01-01")?.day, 24)
})

test("2027 年 24 節氣", () => {
  const terms: [string, string][] = [
    ["2027-01-05", "小寒"], ["2027-01-20", "大寒"], ["2027-02-04", "立春"], ["2027-02-19", "雨水"], ["2027-03-06", "驚蟄"],
    ["2027-03-21", "春分"], ["2027-04-05", "清明"], ["2027-04-20", "穀雨"], ["2027-05-06", "立夏"], ["2027-05-21", "小滿"],
    ["2027-06-06", "芒種"], ["2027-06-21", "夏至"], ["2027-07-07", "小暑"], ["2027-07-23", "大暑"], ["2027-08-08", "立秋"],
    ["2027-08-23", "處暑"], ["2027-09-08", "白露"], ["2027-09-23", "秋分"], ["2027-10-08", "寒露"], ["2027-10-23", "霜降"],
    ["2027-11-07", "立冬"], ["2027-11-22", "小雪"], ["2027-12-07", "大雪"], ["2027-12-22", "冬至"],
  ]
  for (const [date, term] of terms) assert.equal(solarTerm(date), term, date)
  assert.equal(solarTerm("2027-02-05"), undefined)
})

test("閏月與指定農曆日", () => {
  assert.deepEqual(lunarDate("2020-05-23"), { month: 4, leap: true, day: 1 })
  assert.equal(lunarLabel("2020-05-23"), "農曆閏四月初一")
  assert.equal(lunarDateOf(2027, 5, 5), "2027-06-09")
  assert.equal(lunarDateOf(2027, 8, 15), "2027-09-15")
  // A leap fourth month in 2020 does not count as the fourth month.
  assert.equal(lunarDateOf(2020, 4, 1), "2020-04-23")
})

test("月曆格文字：節氣、月份、農曆日", () => {
  assert.equal(lunarCellText("2027-02-04"), "立春")
  assert.equal(lunarCellText("2027-02-06"), "正月")
  assert.equal(lunarCellText("2027-11-28"), "冬月")
  assert.equal(lunarCellText("2027-12-28"), "臘月")
  assert.equal(lunarCellText("2020-05-23"), "閏四")
  assert.equal(lunarCellText("2027-02-09"), "初四")
  assert.equal(lunarCellText("2027-02-15"), "初十")
  assert.equal(lunarCellText("2027-02-25"), "二十")
  assert.equal(lunarCellText("2027-02-26"), "廿一")
  assert.equal(lunarCellText("2027-03-07"), "三十")
  assert.equal(lunarLabel("2027-02-04"), "農曆十二月廿八")
  assert.equal(lunarLabel("2027-11-28"), "農曆十一月初一")
})

test("資料範圍外不顯示農曆", () => {
  assert.deepEqual(lunarRange, { first: "2020-01-01", last: "2050-12-31" })
  for (const date of ["2019-12-31", "2051-01-01"]) {
    assert.equal(lunarDate(date), undefined)
    assert.equal(solarTerm(date), undefined)
    assert.equal(lunarCellText(date), undefined)
    assert.equal(lunarLabel(date), undefined)
  }
  assert.deepEqual(lunarDate("2020-01-01"), { month: 12, leap: false, day: 7 })
  assert.equal(typeof lunarCellText("2050-12-31"), "string")
})
