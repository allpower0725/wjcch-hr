import assert from "node:assert/strict"
import test from "node:test"

import { clock, dayActions, dayBadges, dayIssues, dayLabel, dayMarks, daySummary, endpointLabel, endpointTone, hasIssue, overtimeDay,
  correctableOvertime, isRostered, overtimeMinutes,
  initialAttendanceDate, monthEnd, monthLabel, shiftName, shiftPoints, shiftTimes, summarize, validAttendanceMonth, withLongLeaves, type AttendanceDay, type AttendanceOvertime,
  type AttendanceShift, type ShiftBreak } from "./attendance"

const work = (changes: Partial<AttendanceShift> = {}): AttendanceShift => ({
  kind: "work", code: "A", name: "A 班",
  segments: [
    { start: "2026-12-09T08:00:00+08:00", end: "2026-12-09T12:00:00+08:00" },
    { start: "2026-12-09T13:00:00+08:00", end: "2026-12-09T17:00:00+08:00" },
  ],
  start: "2026-12-09T08:00:00+08:00", end: "2026-12-09T17:00:00+08:00", phase: "closed",
  in: { state: "ok", at: "2026-12-09T07:50:00+08:00" }, out: { state: "ok", at: "2026-12-09T17:05:00+08:00" },
  ...changes,
})

const day = (shift?: AttendanceShift, date = "2026-12-09"): AttendanceDay => ({ date, shift, punches: [] })

test("times are shown in Taipei, marked when they fall on another day", () => {
  assert.equal(clock("2026-12-09T00:30:00Z", "2026-12-09"), "08:30")
  assert.equal(clock("2026-12-09T23:10:00Z", "2026-12-09"), "次日 07:10")
  assert.equal(clock("2026-12-08T15:50:00Z", "2026-12-09"), "前一日 23:50")
  assert.equal(clock("2026-12-12T01:00:00Z", "2026-12-09"), "12/12 09:00")
  assert.equal(dayLabel("2026-12-09"), "12 月 9 日（三）")
  assert.equal(monthLabel("2026-01"), "2026 年 1 月")
})

test("shift names and times follow the roster", () => {
  assert.deepEqual(shiftTimes(work(), "2026-12-09"), ["08:00–12:00", "13:00–17:00"])
  const night = work({ segments: [{ start: "2026-12-09T23:00:00+08:00", end: "2026-12-10T07:00:00+08:00" }] })
  assert.deepEqual(shiftTimes(night, "2026-12-09"), ["23:00–次日 07:00"])
  assert.equal(shiftName(work()), "A 班")
  assert.equal(shiftName({ kind: "off", code: "R" }), "R")
  assert.equal(shiftName({ kind: "off" }), "休假")
  assert.equal(shiftName({ kind: "work" }), "班次")
})

test("endpoints read as plain words with their minutes", () => {
  assert.equal(endpointLabel({ state: "late", at: "x", minutes: 12 }), "遲到 12 分鐘")
  assert.equal(endpointLabel({ state: "ok", at: "x" }), "準時")
  assert.equal(endpointLabel({ state: "syncing" }), "打卡資料同步中")
  assert.deepEqual(["ok", "early", "missing", "syncing", "no_account", "pending"].map((state) =>
    endpointTone({ state: state as never })), ["ok", "issue", "issue", "notice", "notice", "neutral"])
})

test("a day lists its problems as badges, otherwise where the shift stands", () => {
  assert.deepEqual(dayBadges(day(work()), false), [{ label: "正常", tone: "ok" }])
  const late = day(work({ in: { state: "late", at: "x", minutes: 12 }, out: { state: "early", at: "y", minutes: 30 } }))
  assert.deepEqual(dayIssues(late), ["late", "early"])
  assert.deepEqual(dayBadges(late, false).map((badge) => badge.label), ["遲到 12 分鐘", "早退 30 分鐘"])
  const missing = day(work({ in: { state: "missing" }, out: { state: "missing" } }))
  assert.deepEqual(dayBadges(missing, false).map((badge) => badge.label), ["缺上班卡", "缺下班卡"])
  assert.deepEqual(dayBadges(day(work({ phase: "open", out: { state: "pending" } })), false)[0].label, "進行中")
  assert.deepEqual(dayBadges(day(work({ phase: "upcoming", in: { state: "pending" }, out: { state: "pending" } })), false)[0].label,
    "尚未開始")
  assert.deepEqual(dayBadges(day(work({ phase: "syncing", out: { state: "syncing" } })), false),
    [{ label: "打卡資料同步中", tone: "notice" }])
  assert.deepEqual(dayBadges(day(work({ in: { state: "no_account" }, out: { state: "no_account" } })), false)[0].label,
    "未設定打卡帳號")
  assert.deepEqual(dayBadges(day(), false), [{ label: "尚未排班", tone: "neutral" }])
  assert.deepEqual(dayBadges(day({ kind: "off", code: "R", name: "例假" }), false), [{ label: "休假", tone: "neutral" }])
  assert.deepEqual(dayBadges(day(work({ in: undefined, out: undefined })), true), [{ label: "免打卡", tone: "neutral" }])
  assert.deepEqual(dayBadges(day(work({ in: undefined, out: undefined, segments: [] })), false),
    [{ label: "未設定時段", tone: "neutral" }])
})

test("the month counts shifts and each kind of problem", () => {
  const days = [
    day(work()),
    day(work({ in: { state: "late", at: "x", minutes: 3 } })),
    day(work({ in: { state: "missing" }, out: { state: "missing" } })),
    day(work({ out: { state: "early", at: "x", minutes: 1 } })),
    day({ kind: "off", code: "R" }),
    day(),
  ]
  assert.deepEqual(summarize(days), { shifts: 4, late: 1, early: 1, missing: 2, leaveMinutes: 0 })
  assert.deepEqual(days.filter(hasIssue).length, 3)
})

test("only real months from 2000 on are accepted", () => {
  assert.equal(validAttendanceMonth("2026-12"), true)
  for (const value of ["2026-13", "2026-1", "1999-12", "26-12", undefined, ["2026-12"]]) {
    assert.equal(validAttendanceMonth(value), false)
  }
})

test("calendar days mark each end of a judged shift", () => {
  assert.deepEqual(dayMarks(undefined, false), { kind: "none" })
  assert.deepEqual(dayMarks(day({ kind: "off", code: "R" }), false), { kind: "off" })
  assert.deepEqual(dayMarks(day(work()), false), { kind: "shift", marks: ["ok", "ok"] })
  assert.deepEqual(dayMarks(day(work()), true), { kind: "code", code: "A" })
  const ahead = day(work({ phase: "upcoming", in: { state: "pending" }, out: { state: "pending" } }))
  assert.deepEqual(dayMarks(ahead, false), { kind: "code", code: "A" })
  assert.equal(daySummary(ahead, false), "A 班，尚未開始")
  const late = day(work({ in: { state: "late", at: "x", minutes: 3 }, out: { state: "missing" } }))
  assert.deepEqual(dayMarks(late, false), { kind: "shift", marks: ["late", "missing"] })
  const open = day(work({ phase: "open", out: { state: "pending" } }))
  assert.deepEqual(dayMarks(open, false), { kind: "shift", marks: ["ok", "pending"] })
  const unmapped = day(work({ in: { state: "no_account" }, out: { state: "no_account" } }))
  assert.deepEqual(dayMarks(unmapped, false), { kind: "code", code: "A" })
  assert.deepEqual(dayMarks(day({ kind: "work" }), false), { kind: "code", code: "班" })
})

test("calendar days read as one sentence", () => {
  assert.equal(daySummary(undefined, false), "尚未排班")
  assert.equal(daySummary({ date: "2026-12-09", punches: [{ at: "x", role: "extra" }] }, false), "尚未排班，打卡 1 筆")
  assert.equal(daySummary(day({ kind: "off" }), false), "休假")
  assert.equal(daySummary(day({ kind: "off", name: "例假" }), false), "例假，休假")
  assert.equal(daySummary(day(work()), true), "A 班，免打卡")
  assert.equal(daySummary(day(work({ out: { state: "early", at: "y", minutes: 30 } })), false),
    "A 班，上班準時，下班早退 30 分鐘")
  assert.equal(daySummary(day(work({ in: { state: "missing" }, out: { state: "early", at: "y", minutes: 270 } })), false),
    "A 班，上班缺卡，下班早退 270 分鐘")
})

test("requests open only where they make sense", () => {
  const today = "2026-12-10"
  const blocked = (target: AttendanceDay, exempt = false, account = true) => dayActions(target, today, exempt, account)
  const missing = day(work({ out: { state: "missing" } }))
  assert.deepEqual(blocked(missing), { correction: null, leave: null, overtime: null })
  assert.equal(blocked(day(work())).correction, "上下班打卡都正常，不需補打卡。")
  assert.equal(blocked(day(work({ in: { state: "late", at: "x", minutes: 5 } }))).correction, null)
  assert.equal(blocked(day(work({ phase: "open", out: { state: "pending" } }))).correction,
    "上班遲到可隨時申請，其他問題在班次（含相連加班）結束 30 分鐘後申請。")
  assert.equal(blocked(day(work({ phase: "syncing", out: { state: "syncing" } }))).correction,
    "打卡資料同步中，同步完成後才能申請。")
  assert.equal(blocked(missing, true).correction, "您不需打卡，不需補打卡。")
  assert.equal(blocked(missing, false, false).correction, "尚未設定打卡帳號，請洽系統管理者。")
  const ahead = day(work({ phase: "upcoming", in: { state: "pending" }, out: { state: "pending" } }), "2026-12-11")
  assert.deepEqual(blocked(ahead), { correction: "班次（含相連加班）結束 30 分鐘後才能申請。", leave: null, overtime: null })
  assert.deepEqual(blocked(day({ kind: "off" }, "2026-12-12")),
    { correction: "這天沒有上班班次，不需補打卡。", leave: "這天是休假，不需請假。", overtime: null })
  assert.deepEqual(blocked({ date: "2026-12-12", punches: [] }),
    { correction: "這天沒有上班班次，不需補打卡。", leave: "這天沒有已生效的班表。", overtime: "這個月的班表尚未生效。" })
})

test("overtime is not offered for a past day whose shift was left within 5 minutes of its end", () => {
  const at = (time: string) => `2026-12-18T${time}+08:00`
  const left = (out: string, more: Partial<AttendanceShift> = {}, today = "2026-12-23", exempt = false, account = true) => dayActions({ date: "2026-12-18",
    shift: work({ segments: [{ start: at("08:00:00"), end: at("12:00:00") }, { start: at("13:00:00"), end: at("17:00:00") }], start: at("08:00:00"), end: at("17:00:00"), ...more }),
    punches: [{ at: at("07:32:54"), role: "in" }, { at: at(out), role: "out" }] }, today, exempt, account).overtime
  const none = "提早上班未滿 30 分鐘、下班後未滿 5 分鐘，沒有可申請的加班。"
  assert.deepEqual(["16:55:59", "16:56:00", "17:03:01", "17:04:59", "17:05:00"].map((out) => left(out)), [null, none, none, none, null])
  // Not on the day itself, for staff who do not punch, or where an approved 補打卡 is later.
  assert.equal(left("17:03:01", {}, "2026-12-18"), null)
  assert.equal(left("17:03:01", {}, "2026-12-23", true), null)
  assert.equal(left("17:03:01", { out: { state: "ok", at: at("19:00:00"), corrected: true } }), null)
  assert.equal(left("17:03:01", {}, "2026-12-26"), "只能補申請 7 天內的加班。")
})

test("overtime before a shift is offered from 30 minutes on, on the day it began", () => {
  const target = (date: string, start: string, end: string, into: string, out: string): AttendanceDay => ({ date,
    shift: work({ segments: [{ start: start + "+08:00", end: end + "+08:00" }], start: start + "+08:00", end: end + "+08:00" }),
    punches: [{ at: into + "+08:00", role: "in" }, { at: out + "+08:00", role: "out" }] })
  const overtime = (item: AttendanceDay, today = "2026-12-23") => dayActions(item, today, false, true).overtime
  const morning = (into: string) => target("2026-12-18", "2026-12-18T08:00:00", "2026-12-18T17:00:00", `2026-12-18T${into}`, "2026-12-18T17:03:00")
  assert.equal(overtime(morning("07:30:59")), null)
  assert.equal(overtime(morning("07:31:00")), "提早上班未滿 30 分鐘、下班後未滿 5 分鐘，沒有可申請的加班。")
  assert.equal(overtimeDay(morning("06:30:00"), "2026-12-23"), "2026-12-18")
  const night = (out: string) => target("2026-12-18", "2026-12-18T00:00:00", "2026-12-18T08:00:00", "2026-12-17T22:28:00", `2026-12-18T${out}`)
  assert.equal(overtime(night("08:02:00")), null)
  assert.equal(overtimeDay(night("08:02:00"), "2026-12-23"), "2026-12-17")
  assert.equal(overtime(night("08:02:00"), "2026-12-25"), "只能補申請 7 天內的加班。")
  // With overtime after the shift too, or on the day itself, the form opens on the day of the shift.
  assert.equal(overtimeDay(night("09:30:00"), "2026-12-23"), "2026-12-18")
  assert.equal(overtimeDay(night("08:02:00"), "2026-12-18"), "2026-12-18")
})

test("overtime opens from 7 days back on, on any day of an effective roster but 長假", () => {
  const today = "2027-01-10"
  const overtime = (target: AttendanceDay, exempt = false) => dayActions(target, today, exempt, true).overtime
  assert.equal(overtime(day(work(), "2027-01-03")), null)
  assert.equal(overtime(day(work(), "2027-01-02")), "只能補申請 7 天內的加班。")
  assert.equal(overtime(day({ kind: "off" }, "2027-01-09")), null)
  assert.equal(overtime(day({ kind: "off" }, "2027-01-20")), null)
  assert.equal(overtime({ date: "2027-02-01", punches: [] }), "這個月的班表尚未生效。")
  // 加班申請 lists the days up to the end of next month, however far the effective rosters go.
  assert.equal(overtime(day(work(), "2027-02-28")), null)
  assert.equal(overtime(day(work(), "2027-03-01")), "只能申請到下個月底的加班。")
  // A day left blank in a month with an effective roster is a day off, whether or not anyone punched.
  const blank = { date: "2027-01-09", punches: [] }
  assert.equal(isRostered([blank]), false)
  assert.equal(isRostered([blank, day({ kind: "off" }, "2027-01-20")]), true)
  assert.equal(dayActions(blank, today, false, true, true).overtime, null)
  assert.equal(dayActions({ ...blank, date: "2027-01-02" }, today, false, true, true).overtime, "只能補申請 7 天內的加班。")
  assert.equal(dayActions({ ...blank, date: "2027-01-11" }, today, true, true, true).overtime, "免打卡人員請在加班結束後申請。")
  assert.equal(overtime(day(work(), "2027-01-11"), true), "免打卡人員請在加班結束後申請。")
  assert.equal(overtime(day(work(), "2027-01-10"), true), null)
  const leaves = [{ employeeId: 1, first: "2027-01-08", last: "2027-01-09", type: "maternity" as const }]
  const [onShift, offDay] = withLongLeaves([day(onLeave(), "2027-01-08"), day({ kind: "off" }, "2027-01-09")], leaves)
  assert.equal(overtime(onShift), "長假期間不能申請加班。")
  assert.equal(overtime(offDay), "長假期間不能申請加班。")
})

const overtimeItem = (caseId: string, status: "submitted" | "approved", result: Partial<NonNullable<AttendanceOvertime["result"]>> | null): AttendanceOvertime => ({
  caseId, date: "2026-12-22", startsAt: "2026-12-22T17:00:00+08:00", endsAt: "2026-12-22T19:00:00+08:00", minutes: 120,
  compensation: "comp_leave", status,
  result: result && { state: "counted", minutes: 107, inAt: null, inCorrected: false, outAt: null, outCorrected: false, earlyMinutes: 0,
    lateMinutes: 0, apply: [], pending: {}, ...result },
})

test("the month's overtime adds up what counts", () => {
  assert.equal(overtimeMinutes(undefined), 0)
  assert.equal(overtimeMinutes([overtimeItem("1", "approved", {}), overtimeItem("2", "submitted", null),
    overtimeItem("3", "approved", { state: "missing", minutes: 0 }), overtimeItem("4", "approved", { state: "upcoming", minutes: 60 }),
    overtimeItem("5", "approved", { minutes: 180 })]), 287)
})

test("overtime missing a punch opens 補打卡 within this and last month", () => {
  const today = "2026-12-23"
  const missing = overtimeItem("3", "approved", { state: "missing", apply: ["out"] })
  assert.equal(correctableOvertime([overtimeItem("1", "approved", {}), missing], today), "3")
  assert.equal(correctableOvertime([overtimeItem("1", "approved", { pending: { out: "9" } })], today), "1")
  assert.equal(correctableOvertime([overtimeItem("1", "approved", {}), overtimeItem("2", "submitted", null)], today), undefined)
  assert.equal(correctableOvertime([{ ...missing, date: "2026-10-31" }], today), undefined)
})

test("punch corrections open within the period, for a late clock-in at once and for pending cases", () => {
  const today = "2026-12-10"
  const correction = (target: AttendanceDay) => dayActions(target, today, false, true).correction
  assert.equal(correction(day(work({ out: { state: "missing" } }), "2026-10-31")), "只能申請本月與上個月的補打卡。")
  assert.equal(correction(day(work({ out: { state: "missing" } }), "2026-11-01")), null)
  const lateOpen = day(work({ phase: "open", in: { state: "late", at: "x", minutes: 12 }, out: { state: "pending" } }))
  assert.equal(correction(lateOpen), null)
  const afternoon = day(work({ phase: "open", in: { state: "pending" }, out: { state: "early", at: "y", minutes: 200 } }))
  assert.equal(correction(afternoon), "上班遲到可隨時申請，其他問題在班次（含相連加班）結束 30 分鐘後申請。")
  assert.equal(correction(day(work({ phase: "syncing", in: { state: "late", at: "x", minutes: 3 }, out: { state: "syncing" } }))), null)
  assert.equal(correction(day(work({ out: { state: "missing", pendingCaseId: "8" } }))), null)
  assert.equal(correction(day(work({ in: { state: "ok", at: "x", pendingCaseId: "8" } }))), null)
  const fixed = day(work({ in: { state: "ok", at: "2026-12-09T07:58:00+08:00", corrected: true, punchedAt: "2026-12-09T08:06:00+08:00" } }))
  assert.deepEqual(dayIssues(fixed), [])
  assert.equal(correction(fixed), "已核准補打卡，不需再補打卡。")
  assert.match(daySummary(fixed, false), /補打卡/)
  const stillLate = day(work({ in: { state: "late", at: "x", minutes: 2, corrected: true } }))
  assert.deepEqual(dayIssues(stillLate), ["late"])
  assert.equal(correction(stillLate), "已核准補打卡，不需再補打卡。")
})

test("a month opens on today, its last day when past, or its first day when ahead", () => {
  assert.equal(monthEnd("2026-02"), "2026-02-28")
  assert.equal(monthEnd("2028-02"), "2028-02-29")
  assert.equal(initialAttendanceDate("2026-12", "2026-12-10"), "2026-12-10")
  assert.equal(initialAttendanceDate("2026-11", "2026-12-10"), "2026-11-30")
  assert.equal(initialAttendanceDate("2027-01", "2026-12-10"), "2027-01-01")
})

const wholeLeave = { approved: { minutes: 480, whole: true, types: ["annual" as const] } }
const onLeave = (changes: Partial<AttendanceShift> = {}) => work({ in: undefined, out: undefined, leave: wholeLeave, ...changes })
const partLeave = { approved: { minutes: 120, whole: false, types: ["personal" as const] } }
const askedLeave = { pending: { caseIds: ["9"], whole: true } }

test("leave opens on work days from 7 days back on", () => {
  const today = "2026-12-10"
  const leave = (target: AttendanceDay) => dayActions(target, today, false, true).leave
  assert.equal(leave(day(work(), "2026-12-02")), "只能補申請 7 天內的請假。")
  assert.equal(leave(day(work(), "2026-12-03")), null)
  assert.equal(leave(day(work({ phase: "upcoming", in: { state: "pending" }, out: { state: "pending" } }), "2026-12-11")), null)
  assert.equal(leave(day({ kind: "off" }, "2026-12-02")), "這天是休假，不需請假。")
  assert.equal(leave({ date: "2026-12-11", punches: [] }), "這天沒有已生效的班表。")
})

test("a shift on leave throughout needs no punch correction and has no problems", () => {
  const today = "2026-12-10"
  const correction = (target: AttendanceDay) => dayActions(target, today, false, true).correction
  const asked = day(work({ in: { state: "late", at: "x", minutes: 9 }, out: { state: "missing" }, leave: askedLeave }))
  assert.equal(correction(asked), "這班已請假，不需補打卡。")
  assert.deepEqual(dayIssues(asked), [])
  assert.equal(correction(day(onLeave())), "這班已請假，不需補打卡。")
  assert.deepEqual(dayIssues(day(onLeave())), [])
  assert.equal(correction(day(work({ in: { state: "late", at: "x", minutes: 9 }, leave: partLeave }))), null)
})

test("leave shows in the day's words, badges and marks", () => {
  assert.equal(daySummary(day(onLeave({ name: "日班" })), false), "日班，請假（特休）8 小時")
  assert.equal(daySummary(day(onLeave()), true), "A 班，請假（特休）8 小時")
  assert.equal(daySummary(day(work({ leave: partLeave })), false), "A 班，上班準時，下班準時，請假 2 小時")
  assert.equal(daySummary(day(work({ in: { state: "pending" }, out: { state: "pending" }, phase: "upcoming", leave: askedLeave })), false),
    "A 班，請假簽核中")
  assert.deepEqual(dayBadges(day(onLeave()), false), [{ label: "請假（特休）", tone: "neutral" }])
  assert.deepEqual(dayBadges(day(work({ leave: askedLeave, out: { state: "missing" } })), false),
    [{ label: "請假簽核中", tone: "notice" }])
  assert.deepEqual(dayBadges(day(work({ leave: partLeave })), false),
    [{ label: "正常", tone: "ok" }, { label: "請假 2 小時", tone: "neutral" }])
  assert.deepEqual(dayMarks(day(onLeave()), false), { kind: "leave" })
  assert.deepEqual(dayMarks(day(work({ leave: askedLeave })), false), { kind: "leave" })
  assert.deepEqual(dayMarks(day(work({ leave: partLeave })), false), { kind: "shift", marks: ["ok", "ok"] })
})

test("the month counts leave in hours and leaves shifts on leave throughout out of the shifts", () => {
  assert.deepEqual(summarize([day(onLeave()), day(work())]), { shifts: 1, late: 0, early: 0, missing: 0, leaveMinutes: 480 })
  assert.equal(summarize([day(work({ leave: partLeave }))]).leaveMinutes, 120)
})

test("長假 marks the days without a shift and leaves worked days to their own leave", () => {
  const off = day({ kind: "off" }, "2026-12-08")
  const shift = day(onLeave(), "2026-12-09")
  const punched = { date: "2026-12-10", punches: [{ at: "2026-12-10T08:00:00+08:00", role: "extra" as const }] }
  const days = [off, shift, punched]
  assert.equal(withLongLeaves(days, undefined), days)
  assert.equal(withLongLeaves(days, []), days)
  const marked = withLongLeaves(days, [{ employeeId: 1, first: "2026-12-08", last: "2026-12-11", type: "maternity" }])
  assert.deepEqual(marked.map((item) => [item.date, daySummary(item, false)]), [
    ["2026-12-08", "長假（產假）"], ["2026-12-09", "A 班，請假（特休）8 小時"],
    ["2026-12-10", "長假（產假），打卡 1 筆"], ["2026-12-11", "長假（產假）"]])
  assert.deepEqual(dayBadges(marked[3], false), [{ label: "長假（產假）", tone: "neutral" }])
  assert.deepEqual(dayMarks(marked[3], false), { kind: "leave" })
  assert.equal(dayActions(marked[3], "2026-12-10", false, true).leave, "這天已核准長假。")
  assert.equal(summarize(marked).shifts, 0)
})

test("the ends around a break of 3 hours count, show and open for correction on their own", () => {
  const split = (changes: Partial<AttendanceShift> = {}, item: Partial<ShiftBreak> = {}) => day(work({
    breaks: [{ no: 1, start: "2026-12-09T12:00:00+08:00", end: "2026-12-09T15:00:00+08:00", phase: "closed",
      out: { state: "ok", at: "2026-12-09T12:01:00+08:00" }, in: { state: "ok", at: "2026-12-09T14:58:00+08:00" }, ...item }],
    ...changes,
  }))
  const correction = (target: AttendanceDay) => dayActions(target, "2026-12-09", false, true).correction
  assert.deepEqual(shiftPoints(split().shift!, "2026-12-09").map(({ key, label }) => [key, label]),
    [["in", "上班"], ["out1", "12:00 下班"], ["in1", "15:00 上班"], ["out", "下班"]])
  assert.deepEqual(dayBadges(split(), false), [{ label: "正常", tone: "ok" }])
  assert.deepEqual(dayMarks(split(), false), { kind: "shift", marks: ["ok", "ok", "ok", "ok"] })
  assert.equal(correction(split()), "上下班打卡都正常，不需補打卡。")

  const wrong = split({ in: { state: "late", at: "x", minutes: 3 } },
    { out: { state: "missing" }, in: { state: "late", at: "x", minutes: 9 } })
  assert.deepEqual(dayBadges(wrong, false).map((badge) => badge.label), ["遲到 3 分鐘", "缺 12:00 下班卡", "15:00 上班遲到 9 分鐘"])
  assert.equal(daySummary(wrong, false), "A 班，上班遲到 3 分鐘，12:00 下班缺卡，15:00 上班遲到 9 分鐘，下班準時")
  assert.deepEqual(summarize([wrong]), { shifts: 1, late: 2, early: 0, missing: 1, leaveMinutes: 0 })

  // The clock-out before the break opens once its part is over, whatever the shift still has ahead.
  const open = { phase: "open" as const, out: { state: "pending" as const } }
  const early = { out: { state: "early" as const, at: "x", minutes: 5 }, in: { state: "pending" as const } }
  assert.equal(correction(split(open, early)), null)
  assert.equal(correction(split(open, { ...early, phase: "open" })), "上班遲到可隨時申請，其他問題在該段（含相連加班）結束 30 分鐘後申請。")
  assert.equal(correction(split(open, { out: { state: "missing", corrected: true }, in: { state: "pending", pendingCaseId: "4" } })), null)
  // An end that leave took is not there to show.
  assert.deepEqual(dayMarks(split({}, { in: undefined }), false), { kind: "shift", marks: ["ok", "ok", "ok"] })
})
