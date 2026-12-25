import assert from "node:assert/strict"
import test from "node:test"

import type { LeaveApplication, LeaveRoute } from "./leave-request"
import { approvalStepLabel } from "./roster-approval"
import { applicationTitle, begunShifts, confirmationSummary, dayLabelText, declineProblem, monthHoursText, sourceLabel, waitingText, monthHoursRow, rosterSourceHref, swapProblems, withConfirmSteps,
  type MonthHours, type RosterChange, type SwapConfirmation } from "./shift-swap"

test("a roster day reads as its shift and times, or as the day off", () => {
  assert.equal(dayLabelText({ kind: "work", code: "A", name: "白班", start: "2026-12-14T08:00:00+08:00",
    end: "2026-12-14T17:00:00+08:00" }, "2026-12-14"), "白班 08:00–17:00")
  assert.equal(dayLabelText({ kind: "off", code: "OFF", name: "休假", start: null, end: null }, "2026-12-14"), "休假")
  assert.equal(dayLabelText({ kind: "work", code: "N", name: "大夜", start: "2026-12-14T22:00:00+08:00",
    end: "2026-12-15T06:00:00+08:00" }, "2026-12-14"), "大夜 22:00–次日 06:00")
  // All of it on the next day: the real date, once.
  assert.equal(dayLabelText({ kind: "work", code: "N", name: "N班", start: "2026-12-28T00:00:00+08:00",
    end: "2026-12-28T08:00:00+08:00" }, "2026-12-27"), "N班 12/28 00:00–08:00")
  assert.equal(dayLabelText({ kind: "work", code: "N", name: "N班", start: "2027-01-01T00:00:00+08:00",
    end: "2027-01-01T08:00:00+08:00" }, "2026-12-31"), "N班 1/1 00:00–08:00")
  assert.equal(dayLabelText({ kind: "work", code: "E", name: "E班", start: "2026-12-24T16:00:00+08:00",
    end: "2026-12-25T00:00:00+08:00" }, "2026-12-24"), "E班 16:00–次日 00:00")
  assert.equal(dayLabelText({ kind: "work", code: null, name: null, start: "2026-12-14T08:00:00+08:00",
    end: "2026-12-14T14:00:00+08:00" }, "2026-12-14"), "班次 08:00–14:00")
})

test("a manager is told of the days whose shift has begun", () => {
  const day = (date: string, kind: "work" | "off") => ({ kind, code: null, name: null,
    start: kind === "work" ? `${date}T08:00:00+08:00` : null, end: null })
  const change = (date: string, before: "work" | "off", after: "work" | "off") =>
    ({ date, before: day(date, before), after: day(date, after) }) as unknown as RosterChange
  // A shift moved off its day, one a colleague takes over, and a day off that stays one.
  const changes = [change("2026-12-14", "work", "off"), change("2026-12-16", "off", "work"), change("2026-12-13", "off", "off")]
  assert.deepEqual(begunShifts(changes, Date.parse("2026-12-14T07:59:00+08:00")), [])
  assert.deepEqual(begunShifts(changes, Date.parse("2026-12-14T08:00:00+08:00")), ["2026-12-14"])
  assert.deepEqual(begunShifts(changes, Date.parse("2026-12-17T00:00:00+08:00")), ["2026-12-14", "2026-12-16"])
})

test("the colleague's confirmation comes before the managers", () => {
  const route: LeaveRoute = {
    blockReason: null,
    steps: [
      { position: 1, employee: "王主管", title: "護理長", action: "approve", status: "waiting", units: ["五樓病房"] },
      { position: 2, employee: "陳主任", title: "主任", action: "approve", status: "waiting", units: ["護理部"] },
    ],
  }
  const result = withConfirmSteps(route, [{ employeeId: 7, name: "林同仁", unit: "六樓病房" }])
  assert.deepEqual(result.steps.map((step) => [step.position, step.employee, step.action]),
    [[1, "林同仁", "confirm"], [2, "王主管", "approve"], [3, "陳主任", "approve"]])
  // Several 代班人 each agree first, in the order given.
  const two = withConfirmSteps(route, [{ employeeId: 7, name: "林同仁", unit: "六樓病房" }, { employeeId: 8, name: "張同仁", unit: "六樓病房" }])
  assert.deepEqual(two.steps.map((step) => [step.position, step.employee, step.action]),
    [[1, "林同仁", "confirm"], [2, "張同仁", "confirm"], [3, "王主管", "approve"], [4, "陳主任", "approve"]])
  assert.deepEqual(withConfirmSteps(route, []), route)
  assert.deepEqual(result.steps[0], { position: 1, employee: "林同仁", title: null, action: "confirm", status: "waiting",
    units: ["六樓病房"] })
  assert.equal(route.steps[0].position, 1)
})

test("the swap form says what is still missing", () => {
  const today = "2026-12-17"
  const filled = { date: "2026-12-20", targetId: 7, targetDate: "2026-12-22", reason: "" }
  assert.deepEqual(swapProblems(filled, today), {})
  assert.deepEqual(swapProblems({ date: null, targetId: null, targetDate: null, reason: "" }, today), {
    date: "請選擇調班日期。", target: "請選擇調班對象。", targetDate: "請選擇對象的日期。",
  })
  assert.deepEqual(swapProblems({ ...filled, targetId: "own" }, today), {})
  assert.deepEqual(swapProblems({ ...filled, targetId: "own", targetDate: null }, today), { targetDate: "請選擇要改到哪一天。" })
  assert.deepEqual(swapProblems({ ...filled, date: "2026-12-16" }, today), { date: "調班日期不能早於今天。" })
  assert.deepEqual(swapProblems({ ...filled, date: today }, today), {})
  assert.deepEqual(swapProblems({ ...filled, reason: "說".repeat(201) }, today), { reason: "說明最多 200 字。" })
  assert.deepEqual(swapProblems({ ...filled, reason: ` ${"說".repeat(200)}　` }, today), {})
})

test("a marked roster day opens the case for the people in it and the managers who approved it", () => {
  const source = { caseId: "42", kind: "swap" as const, people: [7, 8], reviewers: [3, 4] }
  assert.equal(rosterSourceHref(source, 8), "/leave?case=42")
  assert.equal(rosterSourceHref(source, 4), "/approvals?type=leave&case=42")
  assert.equal(rosterSourceHref(source, 9), null)
})

test("month hours are the scheduled hours less the leave", () => {
  const hours = (changes: Partial<MonthHours>): MonthHours => ({
    employeeId: 7, employee: "林同仁", month: "2026-12", scheduledBefore: 9600, scheduledAfter: 9600, leaveBefore: 0,
    leaveAfter: 0, ...changes,
  })
  assert.deepEqual(monthHoursRow(hours({ leaveBefore: 480, leaveAfter: 960 })), { before: 9120, after: 8640, change: -480 })
  assert.equal(monthHoursRow(hours({ scheduledAfter: 10080 })).change, 480)
})

test("a request waiting for me says who asks and what for", () => {
  const item: SwapConfirmation = {
    caseId: "7", kind: "swap", applicant: { name: "王小明", unit: "內科" }, submittedAt: "2026-12-14T08:00:00+08:00",
    reason: null, changes: [],
  }
  assert.equal(confirmationSummary(item), "王小明 想和你調班")
  assert.equal(confirmationSummary({ ...item, kind: "substitute" }), "王小明 請你代班")
  assert.equal(confirmationSummary({ ...item, kind: "cancel" }), "王小明 要銷假，不用你代班了")
})

test("a 調班 lists both dates and the colleague, and a leave its 代班人", () => {
  const base = { caseId: "7", status: "submitted", assignee: "陳美玲", submittedAt: "2026-12-14T08:00:00+08:00",
    blockReason: null, confirming: true, declined: false } as const
  const swap: LeaveApplication = { ...base, kind: "swap", date: "2026-12-19", targetDate: "2026-12-21", target: "陳美玲" }
  assert.equal(applicationTitle(swap), "調班 12 月 19 日（六） ↔ 陳美玲 12 月 21 日（一）")
  assert.equal(applicationTitle({ ...swap, target: null }), "調班 12 月 19 日（六） → 12 月 21 日（一）")
  const leave: LeaveApplication = { ...base, kind: "leave", type: "personal", startsAt: "2026-12-19T00:00:00Z",
    endsAt: "2026-12-19T08:00:00Z", minutes: 480, byDay: false, days: null, late: false, substitute: null }
  assert.equal(applicationTitle(leave), "事假 8 小時")
  assert.equal(applicationTitle({ ...leave, type: "maternity", minutes: 0, byDay: true, days: 56 }), "產假 56 天")
  assert.equal(applicationTitle({ ...leave, substitute: "陳美玲" }), "事假 8 小時 · 代班：陳美玲")
  assert.equal(applicationTitle({ ...leave, substitute: "陳美玲、林同仁" }), "事假 8 小時 · 代班：陳美玲、林同仁")
  const cancel: LeaveApplication = { ...base, kind: "cancel", leaveCaseId: "5", type: "personal", startsAt: "2026-12-19T00:00:00Z",
    endsAt: null, beforeEndsAt: "2026-12-19T08:00:00Z", minutes: 480, byDay: false, days: null, substitute: "陳美玲" }
  assert.equal(applicationTitle(cancel), "銷假 事假 8 小時 · 代班：陳美玲")
  assert.equal(applicationTitle({ ...cancel, type: "maternity", minutes: 0, byDay: true, days: 30, substitute: null }), "銷假 產假 30 天")
})

test("declining needs a reason of at most 500 characters", () => {
  assert.equal(declineProblem("　 "), "請填寫不同意的原因。")
  assert.equal(declineProblem("當天已有安排"), undefined)
  assert.equal(declineProblem("字".repeat(500)), undefined)
  assert.equal(declineProblem("字".repeat(501)), "原因最多 500 字。")
})

test("a request waiting for the colleague says so instead of naming a manager", () => {
  assert.equal(waitingText("陳美玲", true), "待 陳美玲 確認")
  assert.equal(waitingText("陳美玲、林同仁", true), "待 陳美玲、林同仁 確認")
  assert.equal(waitingText("林主任", false), "目前簽核人 林主任")
  assert.equal(waitingText(null, false), "")
})

test("a roster day from a case is tagged 調班 or 代班", () => {
  const source = { caseId: "5", people: [1, 2], reviewers: [3] }
  assert.equal(sourceLabel({ ...source, kind: "swap" }), "調班")
  assert.equal(sourceLabel({ ...source, kind: "substitute" }), "代班")
})

test("a month's change in hours reads as a signed number of hours, or 不變", () => {
  assert.equal(monthHoursText(-480), "−8 小時")
  assert.equal(monthHoursText(90), "+1.5 小時")
  assert.equal(monthHoursText(0), "不變")
})

test("the colleague's step reads 確認 with its answer, and the managers' steps keep their labels", () => {
  const step = { position: 1, employee: "陳美玲", title: null, units: ["內科病房"] }
  assert.equal(approvalStepLabel({ ...step, action: "confirm", status: "waiting" }), "待確認")
  assert.equal(approvalStepLabel({ ...step, action: "confirm", status: "waiting", current: true }), "確認 · 目前關卡")
  assert.equal(approvalStepLabel({ ...step, action: "confirm", status: "confirmed" }), "確認 · 已同意")
  assert.equal(approvalStepLabel({ ...step, action: "confirm", status: "declined" }), "確認 · 不同意")
  assert.equal(approvalStepLabel({ ...step, action: "approve", status: "waiting" }), "待簽核")
  assert.equal(approvalStepLabel({ ...step, action: "approve", status: "approved" }), "簽核 · 已核准")
  assert.equal(approvalStepLabel({ ...step, action: "notify", status: "notified" }), "知會 · 已知會")
  assert.equal(approvalStepLabel({ ...step, action: "approve", status: "waiting", departmentIds: [5] }, true), "待彙整")
})
