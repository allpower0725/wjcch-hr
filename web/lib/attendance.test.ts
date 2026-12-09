import assert from "node:assert/strict"
import test from "node:test"

import { clock, dayBadges, dayIssues, dayLabel, endpointLabel, endpointTone, hasIssue, monthLabel, shiftName, shiftTimes,
  summarize, validAttendanceMonth, type AttendanceDay, type AttendanceShift } from "./attendance"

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
  assert.deepEqual(["ok", "early", "missing", "review", "syncing", "no_account", "pending"].map((state) =>
    endpointTone({ state: state as never })), ["ok", "issue", "issue", "issue", "notice", "notice", "neutral"])
})

test("a day lists its problems as badges, otherwise where the shift stands", () => {
  assert.deepEqual(dayBadges(day(work()), false), [{ label: "正常", tone: "ok" }])
  const late = day(work({ in: { state: "late", at: "x", minutes: 12 }, out: { state: "early", at: "y", minutes: 30 } }))
  assert.deepEqual(dayIssues(late), ["late", "early"])
  assert.deepEqual(dayBadges(late, false).map((badge) => badge.label), ["遲到 12 分鐘", "早退 30 分鐘"])
  const missing = day(work({ in: { state: "missing" }, out: { state: "missing" } }))
  assert.deepEqual(dayBadges(missing, false).map((badge) => badge.label), ["缺上班卡", "缺下班卡"])
  assert.deepEqual(dayBadges(day(work({ in: { state: "review" }, out: { state: "review" } })), false),
    [{ label: "待查", tone: "issue" }])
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
    day(work({ in: { state: "review" }, out: { state: "review" } })),
    day(work({ out: { state: "early", at: "x", minutes: 1 } })),
    day({ kind: "off", code: "R" }),
    day(),
  ]
  assert.deepEqual(summarize(days), { shifts: 5, late: 1, early: 1, missing: 2, review: 1 })
  assert.deepEqual(days.filter(hasIssue).length, 4)
})

test("only real months from 2000 on are accepted", () => {
  assert.equal(validAttendanceMonth("2026-12"), true)
  for (const value of ["2026-13", "2026-1", "1999-12", "26-12", undefined, ["2026-12"]]) {
    assert.equal(validAttendanceMonth(value), false)
  }
})
