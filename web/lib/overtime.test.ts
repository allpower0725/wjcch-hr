import assert from "node:assert/strict"
import test from "node:test"
import {
  compensationLabels, compensationSplit, defaultOvertimeStart, defaultOvertimeTimes, formatMinutes, newOvertimeForm, overtimeDateGroups, overtimeDateProblem, overtimeDates, overtimeEnd, overtimePeriod, overtimeProblems, overtimeShiftLabel,
  overtimeStateLabels, parseOvertimePost, resultGaps, resultText, usageWarnings, withPunches, type OvertimeDay, type OvertimeResult, type OvertimeUsage,
} from "./overtime"

const usage = (values: Partial<OvertimeUsage>): OvertimeUsage => {
  const all = { shiftMinutes: 480, dayMinutes: 600, monthMinutes: 600, dayLimit: 720, monthLimit: 2760, ...values }
  return { ...all, overDay: all.dayMinutes > all.dayLimit, overMonth: all.monthMinutes > all.monthLimit }
}
const result = (values: Partial<OvertimeResult>): OvertimeResult => ({
  state: "counted", minutes: 120, inAt: null, inCorrected: false, outAt: null, outCorrected: false,
  earlyMinutes: 0, lateMinutes: 0, apply: [], pending: {}, ...values,
})
const starts = "2026-12-22T17:00:00+08:00"
const ends = "2026-12-22T19:00:00+08:00"
const day = (date: string, kind: "work" | "off", name: string, segments: [string, string][] = []): OvertimeDay =>
  ({ date, kind, name, segments: segments.map(([start, end]) => ({ start: `${start}:00+08:00`, end: `${end}:00+08:00` })) })

test("writes minutes as hours and minutes", () => {
  assert.deepEqual([107, 120, 45, 0].map(formatMinutes), ["1 小時 47 分", "2 小時", "45 分", "0 分"])
})

test("an end at or before the start is on the next day", () => {
  assert.deepEqual(overtimeEnd("2026-12-22", "17:00", "19:30"),
    { startsAt: "2026-12-22T17:00", endsAt: "2026-12-22T19:30", nextDay: false })
  assert.deepEqual(overtimeEnd("2026-12-22", "22:00", "02:00"),
    { startsAt: "2026-12-22T22:00", endsAt: "2026-12-23T02:00", nextDay: true })
  assert.deepEqual(overtimeEnd("2026-12-31", "08:00", "08:00"),
    { startsAt: "2026-12-31T08:00", endsAt: "2027-01-01T08:00", nextDay: true })
})

test("names the time, marking an end on the next day", () => {
  assert.equal(overtimePeriod(starts, ends), "12 月 22 日（二）17:00–19:00")
  assert.equal(overtimePeriod("2026-12-22T14:00:00+00:00", "2026-12-22T18:00:00+00:00"), "12 月 22 日（二）22:00–次日 02:00")
})

test("warns only past the limits", () => {
  assert.deepEqual(usageWarnings(usage({ dayMinutes: 720, monthMinutes: 2760 })), [])
  assert.deepEqual(usageWarnings(usage({ dayMinutes: 725, monthMinutes: 2880 })),
    ["當日工時將達 12 小時 5 分，超過 12 小時", "本月加班將達 48 小時，超過 46 小時"])
})

test("says what the punches came to", () => {
  assert.deepEqual(resultText(result({ minutes: 107, outAt: "2026-12-22T18:47:00+08:00", apply: ["out"] }), starts, ends),
    { label: "已認列 1 小時 47 分", tone: "ok", notes: ["下班打卡 18:47"] })
  assert.deepEqual(resultText(result({ minutes: 0, outAt: "2026-12-22T17:02:00+08:00", apply: ["out"] }), starts, ends),
    { label: "已認列 0 分", tone: "neutral", notes: ["下班打卡 17:02"] })
  assert.deepEqual(resultText(result({ inAt: "2026-12-22T16:52:00+08:00", outAt: "2026-12-23T00:03:00+08:00", outCorrected: true }), starts, ends).notes,
    ["上班打卡 16:52", "下班補打卡 次日 00:03"])
  assert.deepEqual(resultText(result({}), starts, ends).notes, [])
})

test("points out time beyond what was approved", () => {
  assert.deepEqual(resultText(result({ outAt: "2026-12-22T19:40:00+08:00", lateMinutes: 40 }), starts, ends).notes,
    ["打卡到 19:40，超出核准時段 40 分鐘"])
  assert.deepEqual(resultText(result({ inAt: "2026-12-22T16:30:00+08:00", earlyMinutes: 30 }), starts, ends).notes,
    ["16:30 開始打卡，超出核准時段 30 分鐘"])
})

test("names the missing punches", () => {
  assert.deepEqual(resultText(result({ state: "missing", minutes: 0, inAt: "2026-12-22T16:56:00+08:00", apply: ["out"] }), starts, ends),
    { label: "缺下班卡", tone: "issue", notes: ["上班打卡 16:56，補打卡核准後重新認列"] })
  assert.deepEqual(resultText(result({ state: "missing", minutes: 0, apply: ["in", "out"] }), starts, ends),
    { label: "缺上下班卡", tone: "issue", notes: ["補打卡核准後重新認列"] })
  assert.deepEqual(resultText(result({ state: "missing", minutes: 0, apply: ["out"], pending: { in: "8" } }), starts, ends),
    { label: "缺上下班卡", tone: "issue", notes: ["補打卡簽核中"] })
  assert.equal(resultText(result({ state: "missing", minutes: 0, outAt: ends, apply: ["in"] }), starts, ends).label, "缺上班卡")
})

test("says what is still ahead of the matching", () => {
  assert.deepEqual(resultText(result({ state: "upcoming", minutes: 0 }), starts, ends), { label: "待加班", tone: "neutral", notes: [] })
  assert.deepEqual(resultText(result({ state: "pending", minutes: 0 }), starts, ends),
    { label: "比對中", tone: "notice", notes: ["加班結束 30 分鐘且打卡資料同步後認列"] })
  assert.deepEqual(resultText(result({ state: "no_account", minutes: 0 }), starts, ends),
    { label: "無法認列", tone: "notice", notes: ["未設定打卡帳號，無法認列"] })
  assert.deepEqual(Object.values(overtimeStateLabels), ["待加班", "比對中", "已認列", "缺卡", "無法認列"])
  assert.deepEqual(compensationLabels, { comp_leave: "補休", pay: "加班費" })
})

test("explains why less than what was asked for counts", () => {
  assert.deepEqual(resultGaps(result({ minutes: 107, outAt: "2026-12-22T18:47:00+08:00" }), starts, ends),
    ["下班打卡 18:47，早於申請的結束時間 13 分鐘"])
  assert.deepEqual(resultGaps(result({ inAt: "2026-12-22T17:10:00+08:00", outAt: "2026-12-22T19:03:00+08:00" }), starts, ends),
    ["上班打卡 17:10，晚於申請的開始時間 10 分鐘"])
  assert.deepEqual(resultGaps(result({ outAt: "2026-12-22T19:40:00+08:00", lateMinutes: 40 }), starts, ends),
    ["打卡到 19:40，超出申請時段 40 分鐘，超出的時間需另提申請"])
  assert.deepEqual(resultGaps(result({ state: "missing", minutes: 0, apply: ["out"] }), starts, ends), ["缺下班卡，補打卡核准後重新認列"])
  assert.deepEqual(resultGaps(result({ state: "no_account", minutes: 0 }), starts, ends), ["未設定打卡帳號，無法認列"])
  assert.deepEqual(resultGaps(result({ outAt: "2026-12-22T19:03:00+08:00" }), starts, ends), [])
})

test("starts from the shift that ends on the day", () => {
  const days = [
    day("2026-12-21", "work", "大夜班 C", [["2026-12-21T22:00", "2026-12-22T06:00"]]),
    day("2026-12-22", "off", "休假"),
    day("2026-12-23", "work", "日班 A", [["2026-12-23T08:00", "2026-12-23T12:00"], ["2026-12-23T13:00", "2026-12-23T17:00"]]),
    day("2026-12-24", "work", "大夜班 C", [["2026-12-24T22:00", "2026-12-25T06:00"]]),
    day("2026-12-25", "work", "小夜班 B", [["2026-12-25T16:00", "2026-12-26T00:00"]]),
    day("2026-12-27", "work", "日班", [["2026-12-27T08:00", "2026-12-27T17:03"]]),
  ]
  assert.equal(defaultOvertimeStart(days, "2026-12-23"), "17:00")
  assert.equal(defaultOvertimeStart(days, "2026-12-22"), "06:00")
  assert.equal(defaultOvertimeStart(days, "2026-12-24"), "")
  assert.equal(defaultOvertimeStart(days, "2026-12-21"), "")
  assert.equal(defaultOvertimeStart(days, "2026-12-27"), "")
  assert.equal(defaultOvertimeStart(days, "2026-12-28"), "")
})

const punched = (item: OvertimeDay, ...times: string[]): OvertimeDay => ({ ...item, punches: times.map((time) => `${time}+08:00`) })

test("fills in the full 5 minutes the punches of the day cover", () => {
  const work = day("2026-12-21", "work", "A", [["2026-12-21T08:00", "2026-12-21T16:30"]])
  const times = (...punches: string[]) => defaultOvertimeTimes([punched(work, ...punches)], "2026-12-21")
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-21T18:47:59"), { start: "16:30", end: "18:45" })
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-21T18:49:59"), { start: "16:30", end: "18:45" })
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-21T18:50:00"), { start: "16:30", end: "18:50" })
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-22T00:29:00"), { start: "16:30", end: "00:25" })
  // Nothing to go by: no punch after the shift, one less than 5 minutes after it, or none known.
  assert.deepEqual(times("2026-12-21T07:55:10"), { start: "16:30", end: "" })
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-21T16:34:59"), { start: "16:30", end: "" })
  assert.deepEqual(times("2026-12-21T07:55:10", "2026-12-21T16:35:00"), { start: "16:30", end: "16:35" })
  assert.deepEqual(defaultOvertimeTimes([work], "2026-12-21"), { start: "16:30", end: "" })
  // After a night shift the punches are those of the day before.
  const night = punched(day("2026-12-21", "work", "N", [["2026-12-21T22:00", "2026-12-22T06:00"]]), "2026-12-21T21:50:00", "2026-12-22T08:06:00")
  assert.deepEqual(defaultOvertimeTimes([night, day("2026-12-22", "off", "休假")], "2026-12-22"), { start: "06:00", end: "08:05" })
})

test("offers the overtime before a shift from 30 minutes on", () => {
  const work = (...times: string[]) => punched(day("2026-12-21", "work", "A", [["2026-12-21T08:00", "2026-12-21T12:00"], ["2026-12-21T13:00", "2026-12-21T17:00"]]), ...times.map((time) => `2026-12-21T${time}`))
  const offered = (days: OvertimeDay[], today = "2026-12-23") => overtimeDateGroups({ today, exempt: false, days }).flatMap((group) => group.items.map((item) => item.value))
  assert.deepEqual(["07:30:59", "07:31:00"].map((time) => offered([work(time, "17:03:00")]).length), [1, 0])
  const times = (...punches: string[]) => defaultOvertimeTimes([work(...punches)], "2026-12-21")
  assert.deepEqual(times("06:32:10", "17:03:00"), { start: "06:35", end: "08:00" })
  assert.deepEqual(times("06:30:59", "06:31:20", "17:03:00"), { start: "06:30", end: "08:00" })
  // With overtime on both sides, the longer of the two.
  assert.deepEqual(times("06:32:10", "17:06:00"), { start: "06:35", end: "08:00" })
  assert.deepEqual(times("06:32:10", "18:47:00"), { start: "17:00", end: "18:45" })
  // Punched in once more for the shift itself.
  assert.deepEqual(times("06:32:10", "07:55:00", "17:03:00"), { start: "06:35", end: "08:00" })
  // Punched again well before the shift: when that overtime ended is not known, so nothing is filled in for it.
  assert.deepEqual(times("06:32:10", "07:20:00", "17:03:00"), { start: "17:00", end: "" })
  assert.deepEqual(offered([work("06:32:10", "07:20:00", "17:03:00")]), ["2026-12-21"])
})

test("offers the overtime before a shift from midnight on the day it began", () => {
  const night = (date: string, into: string, out: string) => punched(day(date, "work", "N", [[`${date}T00:00`, `${date}T08:00`]]), into, out)
  const days = [punched(day("2026-12-17", "off", "休假")), night("2026-12-18", "2026-12-17T22:28:00", "2026-12-18T08:02:00"),
    night("2026-12-19", "2026-12-18T23:50:00", "2026-12-19T08:02:00")]
  const [late] = overtimeDateGroups({ today: "2026-12-23", exempt: false, days })
  assert.deepEqual(late.items.map((item) => [item.value, item.note]), [["2026-12-17", "次日班打卡 22:28"]])
  assert.deepEqual(defaultOvertimeTimes(days, "2026-12-17"), { start: "22:30", end: "00:00" })
})

test("fills in both ends on a day off from its own punches", () => {
  const off = day("2026-12-19", "off", "休假")
  const times = (...punches: string[]) => defaultOvertimeTimes([punched(off, ...punches)], "2026-12-19")
  assert.deepEqual(times("2026-12-19T08:52:00", "2026-12-19T12:03:00"), { start: "08:55", end: "12:00" })
  assert.deepEqual(times("2026-12-19T08:50:30", "2026-12-19T12:00:00"), { start: "08:50", end: "12:00" })
  assert.deepEqual(times("2026-12-19T08:52:00"), { start: "", end: "" })
  assert.deepEqual(times("2026-12-19T08:52:00", "2026-12-19T08:52:30"), { start: "", end: "" })
  assert.deepEqual(newOvertimeForm([punched(off, "2026-12-19T08:52:00", "2026-12-19T12:03:00")], "2026-12-19"),
    { date: "2026-12-19", start: "08:55", end: "12:00", compensation: "comp_leave", reason: "" })
})

test("shows the punches of the days up to today", () => {
  const work = (date: string) => day(date, "work", "A", [[`${date}T08:00`, `${date}T16:30`]])
  const days = [punched(work("2026-12-16"), "2026-12-16T07:55:00", "2026-12-16T12:01:00", "2026-12-16T18:47:00"),
    punched(work("2026-12-17"), "2026-12-17T07:55:00", "2026-12-17T07:55:20"), punched(work("2026-12-18")),
    punched(day("2026-12-19", "off", "休假")), work("2026-12-21"), punched(work("2026-12-23"), "2026-12-23T07:55:00")]
  const [late, ahead] = overtimeDateGroups({ today: "2026-12-23", exempt: false, days })
  assert.deepEqual(late.items.map((item) => item.note), ["打卡 07:55–18:47", "僅打卡 07:55", "沒有打卡", undefined, undefined])
  // Today is not over: one punch or none is no finding yet.
  assert.deepEqual(ahead.items.map((item) => item.note), ["打卡 07:55"])
  const now = (...times: string[]) => overtimeDateGroups({ today: "2026-12-23", exempt: false, days: [punched(work("2026-12-23"), ...times)] })[0].items[0].note
  assert.equal(now(), undefined)
  assert.equal(now("2026-12-23T07:32:38", "2026-12-23T17:02:11"), "打卡 07:32–17:02")
})

test("leaves out the past days whose shift was left within 5 minutes of its end", () => {
  const work = (date: string) => day(date, "work", "A", [[`${date}T08:00`, `${date}T16:30`]])
  const values = (days: OvertimeDay[]) =>
    overtimeDateGroups({ today: "2026-12-23", exempt: false, days }).flatMap((group) => group.items.map((item) => item.value))
  const left = (time: string) => values([punched(work("2026-12-21"), "2026-12-21T07:55:00", `2026-12-21T${time}`)]).length
  assert.deepEqual(["16:25:59", "16:26:00", "16:30:00", "16:34:59", "16:35:00"].map(left), [1, 0, 0, 0, 1])
  // Nothing says when these were left: no punch, only the one coming in, a day off, or punches that are not known.
  const kept = [punched(work("2026-12-18")), punched(work("2026-12-19"), "2026-12-19T07:55:00"), punched(day("2026-12-20", "off", "休假")), work("2026-12-21")]
  assert.equal(values(kept).length, 4)
  // Today stays, as overtime can still follow.
  assert.deepEqual(values([punched(work("2026-12-23"), "2026-12-23T07:55:00", "2026-12-23T16:31:00")]), ["2026-12-23"])
  // A link to a day that is left out says why.
  const problem = (out: string) => overtimeDateProblem("2026-12-21", { today: "2026-12-23", exempt: false,
    days: [punched(work("2026-12-21"), "2026-12-21T07:55:00", `2026-12-21T${out}`)] })
  assert.equal(problem("16:34:59"), "提早上班未滿 30 分鐘、下班後未滿 5 分鐘，沒有可申請的加班。")
  assert.equal(problem("16:35:00"), undefined)
  // A day without a roster is only there to follow the shift before it.
  const night = (out: string) => punched(day("2026-12-21", "work", "N", [["2026-12-21T22:00", "2026-12-22T06:00"]]), "2026-12-21T21:50:00", `2026-12-22T${out}`)
  assert.deepEqual(values([night("06:02:00")]), [])
  assert.deepEqual(values([night("08:06:00")]), ["2026-12-21", "2026-12-22"])
})

test("counts an approved 補打卡 as a punch of its day", () => {
  const work = day("2026-12-21", "work", "A")
  const attendance = { month: "2026-12", hasAccount: true, exempt: false, days: [{ date: "2026-12-21",
    shift: { kind: "work" as const, in: { state: "ok" as const, at: "2026-12-21T07:55:00+08:00" }, out: { state: "ok" as const, at: "2026-12-21T19:00:00+08:00", corrected: true } },
    punches: [{ at: "2026-12-21T07:55:00+08:00", role: "in" as const }, { at: "2026-12-21T16:31:00+08:00", role: "extra" as const }] }] }
  assert.deepEqual(withPunches([work], [attendance], "2026-12-22"), [punched(work, "2026-12-21T07:55:00", "2026-12-21T16:31:00", "2026-12-21T19:00:00")])
})

test("adds the punches of the attendance record to the days", () => {
  const work = day("2026-12-21", "work", "A"), off = day("2026-12-22", "off", "休假")
  const attendance = { month: "2026-12", hasAccount: true, exempt: false, days: [{ date: "2026-12-21", punches: [{ at: "2026-12-21T07:55:00+08:00", role: "in" as const }] }] }
  assert.deepEqual(withPunches([work, off], [attendance], "2026-12-22"), [punched(work, "2026-12-21T07:55:00"), { ...off, punches: [] }])
  assert.deepEqual(withPunches([work, off], [attendance], "2026-12-21")[1], off)
  assert.deepEqual(withPunches([work], [{ ...attendance, exempt: true }], "2026-12-22"), [work])
  assert.deepEqual(withPunches([work], [{ ...attendance, hasAccount: false }], "2026-12-22"), [work])
  assert.deepEqual(withPunches([work], [{ status: 503, error: "x" }], "2026-12-22"), [work])
  // A month that was not read says nothing about its days.
  assert.deepEqual(withPunches([work], [{ ...attendance, month: "2026-11" }], "2026-12-22"), [work])
})

test("a new request starts at the end of the day's shift, for 補休", () => {
  const days = [day("2026-12-23", "work", "日班", [["2026-12-23T08:00", "2026-12-23T17:00"]])]
  assert.deepEqual(newOvertimeForm(days, "2026-12-23"), { date: "2026-12-23", start: "17:00", end: "", compensation: "comp_leave", reason: "" })
  assert.deepEqual(newOvertimeForm(days), { date: null, start: "", end: "", compensation: "comp_leave", reason: "" })
})

test("lists the day after an evening shift at the end of the last month with a roster", () => {
  const evening = day("2026-12-31", "work", "小夜", [["2026-12-31T16:00", "2027-01-01T00:00"]])
  const data = { today: "2026-12-29", exempt: false, days: [day("2026-12-30", "off", "休假"), evening] }
  assert.deepEqual(overtimeDates(data), ["2026-12-30", "2026-12-31", "2027-01-01"])
  assert.equal(overtimeDateProblem("2027-01-01", data), undefined)
  assert.equal(defaultOvertimeStart(data.days, "2027-01-01"), "00:00")
  // Overtime 3 hours or more after the shift counts for its own day, which has no roster.
  const upTo = (end: string) => ({ ...data, days: [day("2026-12-31", "work", "班", [["2026-12-31T13:00", end]])] })
  assert.deepEqual(overtimeDates(upTo("2026-12-31T21:00")), ["2026-12-31"])
  assert.equal(overtimeDateProblem("2027-01-01", upTo("2026-12-31T21:00")), "這天沒有已生效的班表，不能申請加班。")
  assert.deepEqual(overtimeDates(upTo("2026-12-31T21:30")), ["2026-12-31", "2027-01-01"])
  // A listed day is not listed twice, and staff who need not punch ask only up to today.
  assert.deepEqual(overtimeDates({ ...data, days: [evening, day("2027-01-01", "off", "休假")] }), ["2026-12-31", "2027-01-01"])
  assert.deepEqual(overtimeDates({ ...data, today: "2026-12-31", exempt: true }), ["2026-12-30", "2026-12-31"])
  assert.deepEqual(overtimeDates({ ...data, today: "2027-01-01", exempt: true }), ["2026-12-30", "2026-12-31", "2027-01-01"])
})

test("says why a day cannot be asked for", () => {
  const data = { today: "2027-01-10", exempt: false, days: [day("2027-01-04", "off", "休假"), day("2027-01-12", "off", "休假")] }
  assert.equal(overtimeDateProblem("2027-01-04", data), undefined)
  assert.equal(overtimeDateProblem("2027-01-12", data), undefined)
  assert.equal(overtimeDateProblem("2027-01-02", data), "只能補申請 7 天內的加班。")
  assert.equal(overtimeDateProblem("2027-02-01", data), "這天沒有已生效的班表，不能申請加班。")
  assert.equal(overtimeDateProblem("2027-02-28", data), "這天沒有已生效的班表，不能申請加班。")
  assert.equal(overtimeDateProblem("2027-03-01", data), "只能申請到下個月底的加班。")
  assert.equal(overtimeDateProblem("2027-01-12", { ...data, exempt: true, days: [] }), "免打卡人員請在加班結束後申請。")
})

test("groups the days to choose from, each with its shift", () => {
  const evening = day("2026-12-31", "work", "小夜", [["2026-12-31T16:00", "2027-01-01T00:00"]])
  const days = [
    day("2026-12-29", "work", "A", [["2026-12-29T08:00", "2026-12-29T12:00"], ["2026-12-29T13:00", "2026-12-29T16:30"]]),
    { date: "2026-12-30", kind: "off" as const, name: null, segments: null }, evening,
  ]
  assert.deepEqual(overtimeDateGroups({ today: "2026-12-30", exempt: false, days }), [
    { label: "補申請（近 7 天）", items: [{ value: "2026-12-29", label: "12 月 29 日（二）", detail: "A 08:00–16:30", note: undefined }] },
    { label: "今天與之後", items: [
      { value: "2026-12-30", label: "12 月 30 日（三）今天", detail: "休假", note: undefined },
      { value: "2026-12-31", label: "12 月 31 日（四）", detail: "小夜 16:00–次日 00:00", note: undefined },
      { value: "2027-01-01", label: "1 月 1 日（五）", detail: "接前一天的班", note: undefined },
    ] },
  ])
  assert.deepEqual(overtimeDateGroups({ today: "2027-01-02", exempt: true, days }).map((group) => [group.label, group.items.length]),
    [["補申請（近 7 天）", 4]])
  assert.deepEqual(overtimeDateGroups({ today: "2026-12-30", exempt: false, days: [] }), [])
})

test("says what the month's overtime is exchanged for", () => {
  assert.equal(compensationSplit({ compMinutes: 227, payMinutes: 0 }), "補休")
  assert.equal(compensationSplit({ compMinutes: 0, payMinutes: 120 }), "加班費")
  assert.equal(compensationSplit({ compMinutes: 227, payMinutes: 120 }), "補休 3 小時 47 分、加班費 2 小時")
  assert.equal(compensationSplit({ compMinutes: 0, payMinutes: 0 }), "")
})

test("names the shift of the day", () => {
  assert.equal(overtimeShiftLabel(day("2026-12-22", "work", "日班 A", [["2026-12-22T08:00", "2026-12-22T12:00"], ["2026-12-22T13:00", "2026-12-22T17:00"]])),
    "日班 A 08:00–12:00、13:00–17:00")
  assert.equal(overtimeShiftLabel(day("2026-12-22", "work", "大夜班 C", [["2026-12-22T22:00", "2026-12-23T06:00"]])), "大夜班 C 22:00–次日 06:00")
  assert.equal(overtimeShiftLabel(day("2026-12-26", "off", "休假")), "休假")
  assert.equal(overtimeShiftLabel({ date: "2026-12-26", kind: "off", name: null, segments: null }), "休假")
})

test("asks for each field that is still empty", () => {
  const values = { date: "2026-12-22", start: "17:00", end: "19:00", compensation: "pay" as const, reason: "月底盤點" }
  assert.deepEqual(overtimeProblems(values), {})
  assert.deepEqual(overtimeProblems({ date: null, start: "17:", end: "", compensation: null, reason: " 　\n" }), {
    date: "請選擇加班日期。", start: "請選擇開始時間。", end: "請選擇結束時間。", compensation: "請選擇補休或加班費。", reason: "請填寫加班原因。",
  })
  assert.deepEqual(overtimeProblems({ ...values, reason: "字".repeat(200) }), {})
  assert.deepEqual(overtimeProblems({ ...values, reason: "字".repeat(201) }), { reason: "加班原因最多 200 字。" })
})

test("passes on only well-formed requests", () => {
  const times = { startsAt: "2026-12-22T17:00", endsAt: "2026-12-22T19:05" }
  const submit = { action: "overtimeSubmit", ...times, compensation: "comp_leave", reason: "協助急診支援" }
  assert.deepEqual(parseOvertimePost({ ...submit, reason: " 協助急診支援\n" }), submit)
  assert.deepEqual(parseOvertimePost({ ...submit, previousCaseId: "12" }), { ...submit, previousCaseId: "12" })
  assert.deepEqual(parseOvertimePost({ action: "overtimeQuote", ...times }), { action: "overtimeQuote", ...times })
  assert.deepEqual(parseOvertimePost({ action: "overtimeWithdraw", caseId: "12" }), { action: "overtimeWithdraw", caseId: "12" })
  for (const wrong of [
    null, [], "overtimeSubmit", { action: "overtimes", month: "2026-12" },
    { ...submit, startsAt: "2026-12-22T17:02" }, { ...submit, endsAt: "2026-12-22T24:00" }, { ...submit, endsAt: "2026-02-30T19:00" },
    { ...submit, endsAt: undefined }, { ...submit, extra: 1 }, { ...submit, compensation: "cash" }, { ...submit, compensation: undefined },
    { ...submit, reason: " 　\n" }, { ...submit, reason: "字".repeat(201) }, { ...submit, reason: undefined }, { ...submit, previousCaseId: "x" },
    { action: "overtimeQuote", ...times, reason: "月底盤點" }, { action: "overtimeQuote", ...times, endsAt: "2026-12-22T19:01" },
    { action: "overtimeWithdraw", caseId: "x" }, { action: "overtimeWithdraw", caseId: "12", extra: 1 },
  ]) assert.equal(parseOvertimePost(wrong), null, JSON.stringify(wrong))
})
