import assert from "node:assert/strict"
import test from "node:test"
import { correctionAttention, keepUpdates, returnedLeaves, returnedLeaveText, rosterAttention, splitAttention, updateDates,
  type CalendarUpdate, type LeaveAttention, type RosterAttention } from "./attention-items"

test("folds a long list, never for a single item", () => {
  const list = (length: number) => Array.from({ length }, (_, index) => index)
  assert.deepEqual(splitAttention(list(0)), [[], []])
  assert.deepEqual(splitAttention(list(6)), [list(6), []])
  const [shown, folded] = splitAttention(list(208))
  assert.deepEqual([shown.length, folded.length], [5, 203])
  assert.deepEqual([...shown, ...folded], list(208))
})

test("names a day of 補打卡 and its missing ends", () => {
  const day = { date: "2026-12-15", shift: { kind: "work", name: "白班" }, caseId: null, reason: null } as const
  assert.deepEqual(correctionAttention({ ...day, missing: ["out"] }), { title: "12 月 15 日（二） 白班", missing: ["缺下班卡"] })
  assert.deepEqual(correctionAttention({ ...day, missing: ["in", "out"] }).missing, ["缺上班卡", "缺下班卡"])
  assert.deepEqual(correctionAttention({ ...day, missing: [], caseId: "8", reason: "時間與紀錄不符" }).missing, [])
})

test("names returned requests by kind and leaves confirmations to the page", () => {
  const items: LeaveAttention[] = [
    { kind: "confirm", caseId: "1" },
    { kind: "leave", caseId: "2", type: "personal", byDay: true, days: 3, minutes: 1440, substitute: null, reason: "請改日期",
      startsAt: "2026-12-28T00:00:00+08:00", endsAt: "2026-12-31T00:00:00+08:00" },
    { kind: "swap", caseId: "3", date: "2026-12-25", targetDate: "2026-12-26", target: "王小明", reason: null },
    { kind: "cancel", caseId: "4", type: "sick", byDay: true, days: 3, minutes: 1440, substitute: null, reason: "請附說明",
      startsAt: "2026-12-28T00:00:00+08:00", endsAt: null, beforeEndsAt: "2026-12-31T00:00:00+08:00" },
  ]
  const returned = returnedLeaves(items)
  assert.deepEqual(returned.map((item) => item.caseId), ["2", "3", "4"])
  assert.deepEqual(returned.map(returnedLeaveText), [
    { title: "事假 3 天", period: "12 月 28 日（一） – 12 月 30 日（三）" },
    { title: "調班 12 月 25 日（五） ↔ 王小明 12 月 26 日（六）", period: "" },
    { title: "銷假 病假 3 天", period: "12 月 28 日（一） – 12 月 30 日（三） → 全部銷假" },
  ])
})

test("says why a roster waits", () => {
  const roster: RosterAttention = {
    month: "2027-01", unitId: 1, employeeId: 2, status: "draft", reason: null, dueDate: "2026-12-25", late: false,
  }
  assert.deepEqual(rosterAttention(roster), { title: "2027 年 1 月班表", status: "尚未送出", due: "截止日 12 月 25 日（五）" })
  assert.equal(rosterAttention({ ...roster, late: true }).due, "截止日 12 月 25 日（五），已逾期，仍可送出")
  assert.deepEqual(rosterAttention({ ...roster, status: "returned", late: true }), { title: "2027 年 1 月班表", status: "已退回", due: "" })
})

test("names the days of a calendar update", () => {
  assert.equal(updateDates({ startDate: "2027-02-04", endDate: "2027-02-04" }), "2027 年 2 月 4 日（四）")
  assert.equal(updateDates({ startDate: "2027-02-04", endDate: "2027-02-08" }), "2027 年 2 月 4 日（四） – 2 月 8 日（一）")
  assert.equal(updateDates({ startDate: "2026-12-31", endDate: "2027-01-01" }), "2026 年 12 月 31 日（四） – 2027 年 1 月 1 日（五）")
})

test("keeps the calendar's updates once they count as seen", () => {
  const entry = (entryId: string, startDate: string, title = "活動"): CalendarUpdate =>
    ({ entryId, kind: "event", title, startDate, endDate: startDate, change: "added" })
  const first = [entry("9", "2027-01-05"), entry("10", "2027-02-01")]
  assert.deepEqual(keepUpdates([], first), first)
  assert.equal(keepUpdates(first, []), first)
  assert.equal(keepUpdates(first, [entry("9", "2027-01-05")]), first)
  assert.deepEqual(keepUpdates(first, [entry("9", "2027-03-01", "改期"), entry("11", "2027-01-01")]),
    [entry("11", "2027-01-01"), entry("10", "2027-02-01"), entry("9", "2027-03-01", "改期")])
})
