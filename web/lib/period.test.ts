import assert from "node:assert/strict"
import test from "node:test"
import { clampPeriod, offsetPeriod, periodText, pickerKey, pickerPage } from "./period"

test("a period turns by its own unit, across years and leap days", () => {
  assert.equal(offsetPeriod("year", "2026", 1), "2027")
  assert.equal(offsetPeriod("month", "2026-12", 1), "2027-01")
  assert.equal(offsetPeriod("month", "2027-01", -1), "2026-12")
  assert.equal(offsetPeriod("day", "2028-02-28", 1), "2028-02-29")
  assert.equal(offsetPeriod("day", "2027-01-01", -1), "2026-12-31")
})

test("a period is named without zeros, a day with its weekday", () => {
  assert.deepEqual(periodText("year", "2026"), { name: "2026年" })
  assert.deepEqual(periodText("month", "2027-01"), { name: "2027年1月" })
  assert.deepEqual(periodText("day", "2026-12-04"), { name: "2026年12月4日", detail: "週五" })
})

test("the month picker turns only to years with a month to open", () => {
  const page = pickerPage("month", "2026-12", "2025-12", "2027-01")
  assert.equal(page.title, "2026年")
  assert.equal(page.cells.length, 12)
  assert.equal(page.cells[11], "2026-12")
  assert.deepEqual([page.previous, page.next], [true, true])
  assert.deepEqual([pickerPage("month", "2026-12", "2026-11", "2026-12").previous,
    pickerPage("month", "2026-12", "2026-11", "2026-12").next], [false, false])
  assert.equal(pickerPage("month", "2027-01", "2025-12", "2027-01").next, false)
})

test("the year picker offers twelve years at a time and none past the last", () => {
  const first = pickerPage("year", "2027", "2020", "2035")
  assert.deepEqual([first.title, first.cells.length, first.previous, first.next], ["2020–2031年", 12, false, true])
  const last = pickerPage("year", "2032", "2020", "2035")
  assert.deepEqual([last.title, last.cells, last.previous, last.next],
    ["2032–2035年", ["2032", "2033", "2034", "2035"], true, false])
})

test("arrow keys move in the picker's rows, into the next year, and stop at the ends", () => {
  assert.equal(pickerKey("month", "2026-12", "ArrowRight", "2026-01", "2027-02"), "2027-01")
  assert.equal(pickerKey("month", "2026-05", "ArrowUp", "2026-01", "2027-02"), "2026-02")
  assert.equal(pickerKey("month", "2026-12", "ArrowDown", "2026-01", "2027-02"), undefined)
  assert.equal(pickerKey("year", "2020", "ArrowLeft", "2020", "2035"), undefined)
  assert.equal(pickerKey("year", "2026", "Enter", "2020", "2035"), undefined)
  assert.equal(clampPeriod("2027-12", "2026-01", "2027-02"), "2027-02")
})
