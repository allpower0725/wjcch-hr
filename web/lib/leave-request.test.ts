import assert from "node:assert/strict"
import test from "node:test"

import { annualHint, annualProblem, compHint, compNotes, compProblem, formatLeaveDuration, formatLeaveHours, isLateLeave, leaveAmountLabel, leavePeriodLabel, leaveProblems, leaveRangeLabel, leaveShiftLabel, leaveTypes, longLeaveDates,
  longLeaveProblems, longLeaveRangeLabel, parseLeavePost, stalePost, taipeiStamp, type AnnualLeaveBalance, type CompLeaveBalance,
  type LeaveForm, type LongLeaveForm } from "./leave-request"

const now = new Date("2026-12-11T09:00:00+08:00")
const today = "2026-12-11"
const form = (changes: Partial<LeaveForm> = {}): LeaveForm => ({
  type: "personal", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T12:00", reason: "", lateReason: "", ...changes,
})

test("the leave types keep their order and names", () => {
  assert.deepEqual(leaveTypes.map((item) => item.label), [
    "特休", "補休", "病假", "事假", "公假", "喪假", "婚假", "產檢假", "公傷假", "產假", "育嬰假",
  ])
  assert.deepEqual(leaveTypes.map((item) => item.key), [
    "annual", "compensatory", "sick", "personal", "official", "funeral", "marriage", "prenatal", "injury", "maternity", "parental",
  ])
})

test("leave minutes read as hours by the half hour", () => {
  assert.equal(formatLeaveHours(480), "8 小時")
  assert.equal(formatLeaveHours(210), "3.5 小時")
  assert.equal(formatLeaveHours(0), "0 小時")
})

test("only the three leave posts pass, with their text trimmed", () => {
  const submit = { action: "leaveSubmit", type: "sick", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T12:00" }
  assert.equal(parseLeavePost({ ...submit, extra: 1 }), null)
  assert.equal(parseLeavePost({ ...submit, startsAt: "2026-12-11 08:00" }), null)
  assert.equal(parseLeavePost({ ...submit, startsAt: "2026-02-30T08:00" }), null)
  assert.equal(parseLeavePost({ ...submit, type: "nap" }), null)
  assert.equal(parseLeavePost({ ...submit, reason: "說".repeat(201) }), null)
  assert.equal(parseLeavePost({ ...submit, previousCaseId: "x1" }), null)
  assert.deepEqual(parseLeavePost({ ...submit, reason: "  ", lateReason: "　" }), submit)
  assert.deepEqual(parseLeavePost({ ...submit, reason: " 看醫生 ", lateReason: "忘了", previousCaseId: "12" }),
    { ...submit, reason: "看醫生", lateReason: "忘了", previousCaseId: "12" })
  assert.deepEqual(parseLeavePost({ action: "leaveWithdraw", caseId: "12" }), { action: "leaveWithdraw", caseId: "12" })
  assert.equal(parseLeavePost({ action: "leaveWithdraw", caseId: "12", type: "sick" }), null)
  assert.deepEqual(parseLeavePost({ action: "leaveQuote", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T12:00" }),
    { action: "leaveQuote", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T12:00" })
  assert.equal(parseLeavePost({ action: "leaves", month: "2026-12" }), null)
  assert.equal(parseLeavePost(null), null)
})

test("a returned request can be cancelled, and sent again with its earlier days", () => {
  assert.deepEqual(parseLeavePost({ action: "leaveWithdraw", caseId: "9", returned: true }), { action: "leaveWithdraw", caseId: "9", returned: true })
  assert.equal(parseLeavePost({ action: "leaveWithdraw", caseId: "9", returned: "yes" }), null)
  assert.equal(parseLeavePost({ action: "swapConfirm", caseId: "9", returned: true }), null)
})

test("the leave form says what is wrong with each field", () => {
  assert.deepEqual(leaveProblems(form(), now, today), {})
  assert.deepEqual(leaveProblems(form({ type: "" }), now, today), { type: "請選擇假別。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-14T08:15" }), now, today), { startsAt: "請以半小時為單位選擇時間。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-14T08:15" }), now, today, ["2026-12-14T08:15"]), {})
  assert.deepEqual(leaveProblems(form({ endsAt: "2026-12-14T08:00" }), now, today), { endsAt: "結束時間要晚於開始時間。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "", endsAt: "" }), now, today),
    { startsAt: "請選擇開始時間。", endsAt: "請選擇結束時間。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-03T08:00", endsAt: "2026-12-03T12:00", lateReason: "忘了" }), now, today),
    { startsAt: "只能補申請 7 天內的請假。" })
  // One sent again can go back to the day it started, and never less than seven days.
  const early = (startsAt: string, since: string) => leaveProblems(form({ startsAt, endsAt: startsAt.replace("08:00", "12:00"), lateReason: "忘了" }),
    now, today, [], since)
  assert.deepEqual(early("2026-11-20T08:00", "2026-11-20"), {})
  assert.deepEqual(early("2026-11-19T08:00", "2026-11-20"), { startsAt: "開始日最早只能選原本的開始日。" })
  assert.deepEqual(early("2026-12-04T08:00", "2026-12-20"), {})
  assert.deepEqual(early("2026-12-03T08:00", "2026-12-20"), { startsAt: "只能補申請 7 天內的請假。" })
  assert.deepEqual(leaveProblems(form({ reason: "說".repeat(201) }), now, today), { reason: "請假說明最多 200 字。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-11T08:00", endsAt: "2026-12-11T12:00" }), now, today),
    { lateReason: "請填寫補申請原因。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-11T08:00", endsAt: "2026-12-11T12:00", lateReason: "遲".repeat(201) }),
    now, today), { lateReason: "補申請原因最多 200 字。" })
  assert.deepEqual(leaveProblems(form({ startsAt: "2026-12-04T08:00", endsAt: "2026-12-04T12:00", lateReason: "忘了" }), now, today), {})
})

test("leave that has already begun is a late request", () => {
  assert.equal(isLateLeave("2026-12-11T08:59", now), true)
  assert.equal(isLateLeave("2026-12-11T09:00", now), false)
  assert.equal(isLateLeave("2026-12-11T09:01", now), false)
})

test("a leave reads as its day and times, with both days when it crosses midnight", () => {
  assert.equal(leaveRangeLabel("2026-12-14T08:00:00+08:00", "2026-12-14T12:00:00+08:00"), "12 月 14 日（一）08:00–12:00")
  assert.equal(leaveRangeLabel("2026-12-14T14:00:00Z", "2026-12-14T22:00:00Z"), "12 月 14 日（一）22:00 – 12 月 15 日（二）06:00")
})

test("a moment shows as the Taipei date and time the form uses", () => {
  assert.equal(taipeiStamp("2026-12-14T00:30:00Z"), "2026-12-14T08:30")
  assert.equal(taipeiStamp("2026-12-14T23:10:00+08:00"), "2026-12-14T23:10")
})

test("補休 is told to the minute, with what is set aside and what expires", () => {
  const comp = (changes: Partial<CompLeaveBalance>): CompLeaveBalance => ({
    set: true, openingMinutes: 960, isTest: false, setAt: null, earnedMinutes: 1110, balanceMinutes: 2070, pendingMinutes: 240,
    plannedMinutes: 0, availableMinutes: 1830, nextExpiry: { date: "2027-03-01", minutes: 1110 }, expiredMinutes: 0, ...changes,
  })
  assert.deepEqual([2070, 480, 35, 0, -145].map(formatLeaveDuration), ["34 小時 30 分", "8 小時", "35 分", "0 小時", "-2 小時 25 分"])
  assert.equal(compHint(comp({})), "補休簽核中 4 小時，可再申請 30 小時 30 分")
  assert.equal(compHint(comp({ pendingMinutes: 0, plannedMinutes: 480, availableMinutes: 1590 })), "補休預排 8 小時，可再申請 26 小時 30 分")
  assert.equal(compHint(comp({ pendingMinutes: 0, availableMinutes: 0 })), "補休可再申請 0 小時")
  assert.deepEqual(compNotes(comp({})), ["補休可再申請 30 小時 30 分，簽核中 4 小時", "補休最近到期：2027/3/1，18 小時 30 分"])
  // With nothing set aside the balance says it already, and expired hours can still be used.
  assert.deepEqual(compNotes(comp({ pendingMinutes: 0, nextExpiry: null, expiredMinutes: 95 })), ["補休已到期未休：1 小時 35 分，仍可使用"])
  assert.equal(compProblem(comp({}), 1830), undefined)
  assert.equal(compProblem(comp({}), 1860), "補休餘額不足。")
  // Nobody has to set an opening balance first.
  assert.equal(compProblem(comp({ set: false }), 60), undefined)
})

test("特休 needs an opening balance and enough hours left", () => {
  const annual = (changes: Partial<AnnualLeaveBalance>): AnnualLeaveBalance => ({
    set: true, openingMinutes: 960, setAt: "2026-12-01T09:00:00+08:00", balanceMinutes: 960, pendingMinutes: 480,
    plannedMinutes: 0, availableMinutes: 480, nextGrant: null, hireDate: "2020-01-02", ...changes,
  })
  assert.equal(annualProblem(annual({ set: false, availableMinutes: null }), 60), "尚未設定特休起始餘額，請洽人事。")
  assert.equal(annualProblem(annual({}), 510), "特休餘額不足。")
  assert.equal(annualProblem(annual({}), 480), undefined)
  assert.equal(annualHint(annual({})), "特休簽核中 8 小時，可再申請 8 小時")
  assert.equal(annualHint(annual({ plannedMinutes: 960, availableMinutes: -480 })), "特休簽核中 8 小時、預排 16 小時，可再申請 -8 小時")
  assert.equal(annualHint(annual({ pendingMinutes: 0, availableMinutes: 960 })), "特休可再申請 16 小時")
  assert.equal(annualHint(annual({ set: false, availableMinutes: null })), "")
})

test("a shift a leave meets reads as its day, name and times", () => {
  assert.equal(leaveShiftLabel({ date: "2026-12-14", code: "A", name: "白班", start: "2026-12-14T08:00:00+08:00",
    end: "2026-12-14T17:00:00+08:00", minutes: 480, whole: true }), "12 月 14 日（一）白班 08:00–17:00")
  assert.equal(leaveShiftLabel({ date: "2026-12-14", code: "N", start: "2026-12-14T22:00:00+08:00", end: "2026-12-15T06:00:00+08:00",
    minutes: 120, whole: false }), "12 月 14 日（一）N 22:00–次日 06:00")
})

test("調班 posts and 代班人 pass with only their own fields", () => {
  const submit = { action: "leaveSubmit", type: "sick", startsAt: "2026-12-14T08:00", endsAt: "2026-12-15T17:00" }
  const substitutes = [{ date: "2026-12-14", employeeId: 7 }, { date: "2026-12-15", employeeId: 8 }]
  assert.deepEqual(parseLeavePost({ ...submit, substitutes }), { ...submit, substitutes })
  assert.deepEqual(parseLeavePost({ ...submit, substitutes: [] }), submit)
  assert.deepEqual(parseLeavePost({ action: "leaveQuote", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T17:00", substitutes }),
    { action: "leaveQuote", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T17:00", substitutes })
  for (const wrong of [7, [7], [{ date: "2026-12-14" }], [{ date: "2026-12-14", employeeId: 0 }],
    [{ date: "2026-12-14", employeeId: "7" }], [{ date: "2026-02-30", employeeId: 7 }],
    [{ date: "2026-12-14", employeeId: 7, name: "林" }], [substitutes[0], { ...substitutes[1], date: "2026-12-14" }],
    Array.from({ length: 63 }, (_, n) => ({ date: `2026-12-${String(n % 28 + 1).padStart(2, "0")}`, employeeId: 7 }))]) {
    assert.equal(parseLeavePost({ ...submit, substitutes: wrong }), null)
  }
  // A page from before 逐班代班人 is asked to reload rather than lose its 代班人.
  assert.equal(stalePost({ ...submit, substituteId: 7 }), true)
  assert.equal(stalePost({ action: "swapPeople", date: "2026-12-20", purpose: "swap" }), true)
  assert.equal(stalePost({ ...submit, substitutes }), false)
  assert.equal(stalePost(null), false)
  assert.equal(parseLeavePost({ ...submit, substituteId: 7 }), null)

  assert.deepEqual(parseLeavePost({ action: "swapPeople", date: "2026-12-20" }), { action: "swapPeople", date: "2026-12-20" })
  assert.equal(parseLeavePost({ action: "swapPeople", date: "2026-12-20", purpose: "swap" }), null)
  assert.equal(parseLeavePost({ action: "swapPeople", date: "2026-02-30" }), null)
  assert.deepEqual(parseLeavePost({ action: "swapDates", date: "2026-12-20", targetId: 7 }),
    { action: "swapDates", date: "2026-12-20", targetId: 7 })
  assert.equal(parseLeavePost({ action: "swapDates", date: "2026-12-20", targetId: -7 }), null)
  const swap = { date: "2026-12-20", targetId: 7, targetDate: "2026-12-22" }
  assert.deepEqual(parseLeavePost({ action: "swapQuote", ...swap }), { action: "swapQuote", ...swap })
  assert.equal(parseLeavePost({ action: "swapQuote", ...swap, reason: "x" }), null)
  assert.equal(parseLeavePost({ action: "swapQuote", ...swap, targetDate: "2026-12-22T08:00" }), null)
  assert.deepEqual(parseLeavePost({ action: "swapSubmit", ...swap, reason: " 家裡有事 ", previousCaseId: "12" }),
    { action: "swapSubmit", ...swap, reason: "家裡有事", previousCaseId: "12" })
  assert.deepEqual(parseLeavePost({ action: "swapSubmit", ...swap, reason: "　" }), { action: "swapSubmit", ...swap })
  assert.equal(parseLeavePost({ action: "swapSubmit", ...swap, reason: "說".repeat(201) }), null)
  assert.equal(parseLeavePost({ action: "swapSubmit", ...swap, targetId: "7" }), null)
  // Without a colleague the shift moves to a day off of the applicant's own.
  const own = { date: "2026-12-20", targetDate: "2026-12-22" }
  assert.deepEqual(parseLeavePost({ action: "swapDates", date: "2026-12-20" }), { action: "swapDates", date: "2026-12-20" })
  assert.deepEqual(parseLeavePost({ action: "swapQuote", ...own }), { action: "swapQuote", ...own })
  assert.deepEqual(parseLeavePost({ action: "swapSubmit", ...own, reason: "家裡有事" }), { action: "swapSubmit", ...own, reason: "家裡有事" })
  assert.equal(parseLeavePost({ action: "swapQuote", ...own, targetId: null }), null)
  assert.equal(parseLeavePost({ action: "swapQuote", date: "2026-12-20" }), null)
  assert.deepEqual(parseLeavePost({ action: "swapConfirm", caseId: "12" }), { action: "swapConfirm", caseId: "12" })
  assert.equal(parseLeavePost({ action: "swapConfirm", caseId: "12", reason: "好" }), null)
  assert.deepEqual(parseLeavePost({ action: "swapDecline", caseId: "12", reason: " 那天有事 " }),
    { action: "swapDecline", caseId: "12", reason: "那天有事" })
  assert.equal(parseLeavePost({ action: "swapDecline", caseId: "12" }), null)
  assert.equal(parseLeavePost({ action: "swapDecline", caseId: "12", reason: "　" }), null)
  assert.equal(parseLeavePost({ action: "swapDecline", caseId: "12", reason: "說".repeat(501) }), null)
  assert.deepEqual(parseLeavePost({ action: "swapDecline", caseId: "12", reason: "說".repeat(500) }),
    { action: "swapDecline", caseId: "12", reason: "說".repeat(500) })
})

test("長假 posts carry whole days and never mix with times", () => {
  const submit = { action: "leaveSubmit", type: "maternity", byDay: true, firstDate: "2027-03-01", lastDate: "2027-04-25" }
  const quote = { action: "leaveQuote", byDay: true, firstDate: "2027-03-01", lastDate: "2027-04-25" }
  const substitutes = [{ date: "2027-03-01", employeeId: 7 }]
  assert.deepEqual(parseLeavePost(submit), submit)
  assert.deepEqual(parseLeavePost({ ...submit, reason: " 待產 ", previousCaseId: "12", substitutes }),
    { ...submit, reason: "待產", previousCaseId: "12", substitutes })
  assert.deepEqual(parseLeavePost(quote), quote)
  assert.deepEqual(parseLeavePost({ ...quote, substitutes }), { ...quote, substitutes })
  for (const wrong of [{ byDay: false }, { byDay: "true" }, { firstDate: "2027-02-30" }, { lastDate: undefined },
    { lastDate: "2027-04-25T00:00" }, { startsAt: "2027-03-01T08:00" }]) {
    assert.equal(parseLeavePost({ ...submit, ...wrong }), null)
    assert.equal(parseLeavePost({ ...quote, ...wrong }), null)
  }
  assert.equal(parseLeavePost({ action: "leaveQuote", startsAt: "2026-12-14T08:00", endsAt: "2026-12-14T12:00", firstDate: "2026-12-14" }), null)
})

test("the 長假 form says what is wrong with each field", () => {
  const long = (changes: Partial<LongLeaveForm> = {}) => longLeaveProblems({ type: "maternity", firstDate: "2027-03-01",
    lastDate: "2027-04-25", reason: "", lateReason: "", ...changes }, today)
  assert.deepEqual(long(), {})
  assert.deepEqual(long({ lastDate: "2027-03-01" }), {})
  assert.deepEqual(long({ type: "annual" }), { type: "請選擇假別。" })
  assert.deepEqual(long({ type: "compensatory" }), { type: "請選擇假別。" })
  assert.deepEqual(long({ firstDate: "", lastDate: "" }), { startsAt: "請選擇開始日。", endsAt: "請選擇結束日。" })
  assert.deepEqual(long({ lastDate: "2027-02-28" }), { endsAt: "結束日不能早於開始日。" })
  assert.deepEqual(long({ lastDate: "2029-02-28" }), {})
  assert.deepEqual(long({ lastDate: "2029-03-01" }), { endsAt: "長假一次最長 2 年。" })
  assert.deepEqual(long({ firstDate: "2028-02-29", lastDate: "2030-02-27" }), {})
  assert.deepEqual(long({ firstDate: "2028-02-29", lastDate: "2030-02-28" }), { endsAt: "長假一次最長 2 年。" })
  assert.deepEqual(long({ firstDate: today }), {})
  assert.deepEqual(long({ firstDate: "2026-12-10" }), { lateReason: "請填寫補申請原因。" })
  assert.deepEqual(long({ firstDate: "2026-12-04", lateReason: "住院" }), {})
  assert.deepEqual(long({ firstDate: "2026-12-03", lateReason: "住院" }), { startsAt: "只能補申請 7 天內的請假。" })
  assert.deepEqual(long({ reason: "說".repeat(201) }), { reason: "請假說明最多 200 字。" })
})

test("長假 reads as its days, without the midnight after the last one", () => {
  const leave = { startsAt: "2027-02-28T16:00:00Z", endsAt: "2027-04-26T00:00:00+08:00", minutes: 960, byDay: true, days: 56 }
  assert.deepEqual(longLeaveDates(leave), { first: "2027-03-01", last: "2027-04-25" })
  assert.equal(leavePeriodLabel(leave), "3 月 1 日（一） – 4 月 25 日（日）")
  assert.equal(leaveAmountLabel(leave), "56 天")
  assert.equal(longLeaveRangeLabel("2027-03-01", "2027-03-01"), "3 月 1 日（一）")
  assert.equal(longLeaveRangeLabel("2026-12-28", "2027-01-03"), "2026 年 12 月 28 日（一） – 2027 年 1 月 3 日（日）")
  const shift = { startsAt: "2026-12-14T08:00:00+08:00", endsAt: "2026-12-14T12:00:00+08:00", minutes: 240, byDay: false, days: null }
  assert.equal(leavePeriodLabel(shift), "12 月 14 日（一）08:00–12:00")
  assert.equal(leaveAmountLabel(shift), "4 小時")
})
