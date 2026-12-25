import assert from "node:assert/strict"
import test from "node:test"

import { cancelGaps, cancelPeriods, cancelSince, cancelWays, lastDayProblem, stayingShifts } from "./leave-cancellation"
import { parseLeavePost, type LeaveShift } from "./leave-request"

const today = "2026-12-22"
const shift = (date: string): LeaveShift => ({ date, start: `${date}T08:00:00+08:00`, end: `${date}T17:00:00+08:00`, minutes: 480, whole: true })
const byShift = (...dates: string[]) => ({ byDay: false, startsAt: `${dates[0]}T08:00:00+08:00`,
  endsAt: `${dates[dates.length - 1]}T17:00:00+08:00`, shifts: dates.map(shift) })
const byDay = (first: string, end: string) => ({ byDay: true, startsAt: `${first}T00:00:00+08:00`, endsAt: `${end}T00:00:00+08:00`, shifts: [] })

test("a leave stops at a shift that has a later one to give back, at most seven days ago", () => {
  const dates = ["2026-12-13", "2026-12-14", "2026-12-15", "2026-12-23"]
  assert.deepEqual(stayingShifts(dates.map(shift), today).map((item) => item.date), ["2026-12-14", "2026-12-15"])
  assert.deepEqual(stayingShifts([shift("2026-12-23")], today), [])
})

test("a leave is given back whole while all of it is recent, and early while a later part is", () => {
  assert.deepEqual(cancelWays(byShift("2026-12-23"), today), { full: true, early: false })
  assert.deepEqual(cancelWays(byShift("2026-12-15", "2026-12-16"), today), { full: true, early: true })
  assert.deepEqual(cancelWays(byShift("2026-12-14", "2026-12-15"), today), { full: false, early: true })
  assert.deepEqual(cancelWays(byDay("2026-12-15", "2027-02-01"), today), { full: true, early: true })
  assert.deepEqual(cancelWays(byDay("2026-12-14", "2027-02-01"), today), { full: false, early: true })
  assert.deepEqual(cancelWays(byDay("2026-12-22", "2026-12-23"), today), { full: true, early: false })
})

test("a returned 銷假 can go back to the day it began with", () => {
  assert.equal(cancelSince({ startsAt: "2026-11-20T08:00:00+08:00", lastDate: null }), "2026-11-20")
  assert.equal(cancelSince({ startsAt: "2026-11-20T08:00:00+08:00", lastDate: "2026-11-30" }), "2026-12-01")
  assert.deepEqual(cancelWays(byShift("2026-12-01", "2026-12-02"), today), { full: false, early: false })
  assert.deepEqual(cancelWays(byShift("2026-12-01", "2026-12-02"), today, "2026-12-01"), { full: true, early: true })
  assert.deepEqual(cancelWays(byShift("2026-12-15", "2026-12-16"), today, "2026-12-20"), { full: true, early: true })
  const leave = byDay("2026-11-01", "2027-02-01")
  assert.notEqual(lastDayProblem("2026-11-30", leave, today), undefined)
  assert.equal(lastDayProblem("2026-11-30", leave, today, "2026-12-01"), undefined)
  assert.notEqual(lastDayProblem("2026-11-29", leave, today, "2026-12-01"), undefined)
})

test("the last day of 長假 that stays is inside it, before its last day and not too long ago", () => {
  const leave = byDay("2026-12-01", "2027-02-01")
  assert.equal(lastDayProblem(null, leave, today), "請選擇最後請假日。")
  for (const outside of ["2026-11-30", "2027-01-31", "2027-02-01"]) {
    assert.equal(lastDayProblem(outside, leave, today), "最後請假日要在原請假期間內，並早於原結束日。")
  }
  assert.equal(lastDayProblem("2026-12-13", leave, today), "只能取消 12 月 15 日以後的請假。")
  assert.equal(lastDayProblem("2026-12-14", leave, today), undefined)
  assert.equal(lastDayProblem("2027-01-30", leave, today), undefined)
})

test("銷假 reads as the period before and what is left of it", () => {
  const long = { byDay: true, startsAt: "2026-12-22T00:00:00+08:00", endsAt: null, beforeEndsAt: "2026-12-29T00:00:00+08:00" }
  assert.deepEqual(cancelPeriods(long), { before: "12 月 22 日（二） – 12 月 28 日（一）", after: "全部銷假" })
  assert.equal(cancelPeriods({ ...long, endsAt: "2026-12-24T00:00:00+08:00" }).after, "12 月 22 日（二） – 12 月 23 日（三）")
})

test("days given back without a shift or a roster are counted", () => {
  assert.equal(cancelGaps({ emptyDays: 0, unrosteredDays: 0 }), "")
  assert.equal(cancelGaps({ emptyDays: 3, unrosteredDays: 0 }), "3 天沒有班次")
  assert.equal(cancelGaps({ emptyDays: 3, unrosteredDays: 5 }), "3 天沒有班次，5 天還沒有已生效的班表")
})

test("銷假 posts pass with only their own fields", () => {
  const quote = { action: "leaveQuote", cancelCaseId: "19" }
  const submit = { action: "leaveSubmit", cancelCaseId: "19", lastDate: "2026-12-24", reason: "提前返回", previousCaseId: "21" }
  assert.deepEqual(parseLeavePost(quote), quote)
  assert.deepEqual(parseLeavePost({ ...quote, lastDate: "2026-12-24" }), { ...quote, lastDate: "2026-12-24" })
  assert.deepEqual(parseLeavePost(submit), submit)
  assert.deepEqual(parseLeavePost({ ...submit, reason: "　 " }), { action: "leaveSubmit", cancelCaseId: "19", lastDate: "2026-12-24", previousCaseId: "21" })
  for (const wrong of [{ ...quote, cancelCaseId: 19 }, { ...quote, cancelCaseId: "x" }, { ...quote, lastDate: "2026-02-30" },
    { ...quote, reason: "x" }, { ...quote, type: "sick" }, { ...submit, startsAt: "2026-12-24T08:00" }, { ...submit, byDay: true },
    { ...submit, reason: "長".repeat(201) }, { ...submit, previousCaseId: "" }, { ...submit, action: "leaveWithdraw" }]) {
    assert.equal(parseLeavePost(wrong), null)
  }
})
