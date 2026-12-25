import assert from "node:assert/strict"
import test from "node:test"

import type { AttendanceShift } from "./attendance"
import { askedEnds, blockText, askedOvertimeEnds, correctionBounds, correctionEnds, correctionPoints, correctionProblems, correctionStatusLabels,
  correctionTimeNote, endsText, judgedEnds, overtimeCorrection, parseCorrectionPost, parseApprovalCasePost,
  postedTimes, requestedEnds, resolveCorrectionEnd, resolveCorrectionTime, taipeiClock, type CorrectionInput, type OvertimeCorrectionItem } from "./punch-correction"

const iso = (value: string) => new Date(value).toISOString()

const shift = (start: string, end: string, changes: Partial<AttendanceShift> = {}): AttendanceShift => ({
  kind: "work", code: "A", name: "A 班", segments: [{ start, end }], start, end, phase: "closed",
  in: { state: "late", at: "2026-12-07T07:06:00+08:00", minutes: 66 }, out: { state: "missing" },
  ...changes,
})

const day = shift("2026-12-07T06:00:00+08:00", "2026-12-07T17:00:00+08:00")
const night = shift("2026-12-07T22:00:00+08:00", "2026-12-08T06:00:00+08:00")
const now = new Date("2026-12-10T09:00:00+08:00")

const listed = { date: "2026-12-07", shift: day }

const input = ({ reason = "忘記打卡", ...changes }: { in?: boolean; inTime?: string | null; out?: boolean; outTime?: string | null; reason?: string } = {}):
  CorrectionInput => {
  const { in: clockIn, inTime, out, outTime } = { in: true, inTime: "06:00", out: true, outTime: "17:00", ...changes }
  return { ends: { in: { on: clockIn, time: inTime }, out: { on: out, time: outTime } }, reason }
}

/** 08:00–12:00 and 17:00–21:00, five hours apart. */
const at = (time: string) => `2026-12-23T${time}:00+08:00`
const split = shift(at("08:00"), at("21:00"), {
  segments: [{ start: at("08:00"), end: at("12:00") }, { start: at("17:00"), end: at("21:00") }],
  in: { state: "ok", at: at("07:55") }, out: { state: "ok", at: at("21:02") },
  breaks: [{ no: 1, start: at("12:00"), end: at("17:00"), phase: "closed", out: { state: "missing" },
    in: { state: "late", at: at("17:09"), minutes: 9 } }],
})

test("a correction stays within two hours before the start and four hours after the end", () => {
  assert.deepEqual(correctionBounds(day), {
    in: { min: iso("2026-12-07T04:00:00+08:00"), max: iso("2026-12-07T17:00:00+08:00"), minInclusive: true, maxInclusive: false },
    out: { min: iso("2026-12-07T06:00:00+08:00"), max: iso("2026-12-07T21:00:00+08:00"), minInclusive: false, maxInclusive: true },
  })
})

test("a time of day takes the one date inside the range", () => {
  const { in: clockIn, out: clockOut } = correctionBounds(night)
  assert.equal(resolveCorrectionTime("06:10", clockOut), "2026-12-08T06:10")
  assert.equal(resolveCorrectionTime("10:01", clockOut), null)
  assert.equal(resolveCorrectionTime("21:00", clockIn), "2026-12-07T21:00")
  assert.equal(resolveCorrectionTime("20:00", clockIn), "2026-12-07T20:00")
  assert.equal(resolveCorrectionTime("19:59", clockIn), null)
  // The ends of a range follow its inclusivity.
  assert.equal(resolveCorrectionTime("06:00", clockIn), null)
  assert.equal(resolveCorrectionTime("22:00", clockOut), null)
  assert.equal(resolveCorrectionTime("10:00", clockOut), "2026-12-08T10:00")
  assert.equal(resolveCorrectionTime("6:00", clockOut), null)
  assert.equal(correctionTimeNote("2026-12-08T06:10", "2026-12-07"), "次日")
  assert.equal(correctionTimeNote("2026-12-07T21:00", "2026-12-07"), "")
  assert.equal(correctionTimeNote("2026-12-06T23:30", "2026-12-07"), "前一日")
})

test("a time a day long range reaches twice takes the date nearer the shift", () => {
  const long = shift("2026-12-07T08:00:00+08:00", "2026-12-08T08:00:00+08:00")
  const bounds = correctionBounds(long)
  assert.equal(resolveCorrectionTime("07:00", bounds.in, "first"), "2026-12-07T07:00")
  assert.equal(resolveCorrectionTime("09:00", bounds.out, "last"), "2026-12-08T09:00")
})

test("the form checks each field as it is filled", () => {
  assert.deepEqual(correctionProblems(input(), listed, now), {})
  assert.deepEqual(correctionProblems(input({ out: false, outTime: null }), listed, now), {})
  assert.deepEqual(correctionProblems(input({ in: false, out: false }), listed, now), { ends: "請選擇要補打卡的上班或下班。" })
  assert.deepEqual(correctionProblems(input({ inTime: null }), listed, now), { in: "請輸入上班時間。" })
  assert.deepEqual(correctionProblems(input({ outTime: null }), listed, now), { out: "請輸入下班時間。" })
  assert.deepEqual(correctionProblems(input({ inTime: "03:59" }), listed, now),
    { in: "上班時間要在班次開始前 2 小時到班次結束之間。" })
  assert.deepEqual(correctionProblems(input({ outTime: "21:01" }), listed, now),
    { out: "下班時間要在班次開始後到班次結束後 4 小時之間。" })
  assert.deepEqual(correctionProblems(input({ inTime: "16:00", outTime: "15:00" }), listed, now),
    { in: "上班時間要早於下班時間。" })
  assert.deepEqual(correctionProblems(input(), listed, new Date("2026-12-07T10:00:00+08:00")),
    { out: "補打卡時間不能晚於現在。" })
  assert.deepEqual(correctionProblems(input({ reason: " 　\n" }), listed, now), { reason: "請填寫原因。" })
  assert.deepEqual(correctionProblems(input({ reason: "字".repeat(201) }), listed, now), { reason: "原因最多 200 字。" })
  assert.deepEqual(correctionProblems(input({ reason: ` ${"字".repeat(200)}　` }), listed, now), {})
  // An end left unticked is not checked.
  assert.deepEqual(correctionProblems(input({ out: false, outTime: "03:00" }), listed, now), {})
})

test("only well formed corrections reach the database", () => {
  const submit = { action: "correctionSubmit", date: "2026-12-07", inAt: "2026-12-07T06:00", reason: " 忘記打卡 " }
  assert.deepEqual(parseCorrectionPost(submit), { ...submit, reason: "忘記打卡" })
  assert.deepEqual(parseCorrectionPost({ ...submit, outAt: "2026-12-07T17:00", previousCaseId: "12" }),
    { ...submit, outAt: "2026-12-07T17:00", previousCaseId: "12", reason: "忘記打卡" })
  assert.deepEqual(parseCorrectionPost({ action: "correctionWithdraw", caseId: "9" }), { action: "correctionWithdraw", caseId: "9" })
  const { reason: _reason, ...noReason } = submit
  assert.equal(parseCorrectionPost(noReason), null)
  assert.equal(parseCorrectionPost({ ...submit, reason: "  " }), null)
  assert.equal(parseCorrectionPost({ ...submit, reason: "字".repeat(201) }), null)
  assert.equal(parseCorrectionPost({ ...submit, extra: 1 }), null)
  assert.equal(parseCorrectionPost({ ...submit, inAt: "2026-12-07 06:00" }), null)
  assert.equal(parseCorrectionPost({ ...submit, inAt: "2026-12-07T06:00:00" }), null)
  assert.equal(parseCorrectionPost({ ...submit, inAt: undefined }), null)
  assert.equal(parseCorrectionPost({ ...submit, date: "2026-13-07" }), null)
  assert.equal(parseCorrectionPost({ ...submit, previousCaseId: "0" }), null)
  assert.equal(parseCorrectionPost({ action: "correctionWithdraw", caseId: "x" }), null)
  assert.equal(parseCorrectionPost({ action: "correctionWithdraw", caseId: "9", reason: "" }), null)
  assert.equal(parseCorrectionPost({ action: "correctionWithdraw", caseId: "9", returned: false }), null)
  assert.deepEqual(parseCorrectionPost({ action: "correctionWithdraw", caseId: "9", returned: true }),
    { action: "correctionWithdraw", caseId: "9", returned: true })
  assert.equal(parseCorrectionPost({ action: "corrections", month: "2026-12" }), null)
  assert.equal(parseCorrectionPost(null), null)
  assert.equal(parseCorrectionPost([submit]), null)
})

test("a request whose manager left says who can take it back", () => {
  assert.equal(blockText("目前關卡的簽核人已失效，需由管理者處理。"), "簽核人已失效，請申請人取回後重新送出。")
  assert.equal(blockText("其他原因"), "其他原因")
  assert.equal(blockText(null), null)
})

test("each end of a listed shift says what it needs", () => {
  assert.deepEqual(correctionEnds({ date: "2026-12-07", shift: day, apply: ["in", "out"], pending: {} }), [
    { end: "in", label: "上班遲到 66 分鐘", tone: "issue" },
    { end: "out", label: "下班缺卡", tone: "issue" },
  ])
  assert.deepEqual(correctionEnds({ date: "2026-12-07", shift: day, apply: ["out"], pending: { in: "4" } }), [
    { end: "in", label: "上班補打卡簽核中", tone: "notice" },
    { end: "out", label: "下班缺卡", tone: "issue" },
  ])
  const fixed = { ...day, in: { state: "ok" as const, at: "2026-12-07T06:00:00+08:00", corrected: true } }
  assert.deepEqual(correctionEnds({ date: "2026-12-07", shift: fixed, apply: ["out"], pending: {} }), [
    { end: "out", label: "下班缺卡", tone: "issue" },
  ])
  assert.deepEqual(correctionStatusLabels, {
    submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回", dropped: "已取消",
  })
})

test("an end reads as judged, and as asked for", () => {
  assert.deepEqual(judgedEnds(day, "2026-12-07"), ["上班 07:06 遲到 66 分鐘", "下班 缺卡"])
  const fixed = shift(day.start!, day.end!, { in: { state: "ok", at: "2026-12-07T05:58:00+08:00", corrected: true } })
  assert.equal(judgedEnds(fixed, "2026-12-07")[0], "上班 05:58 補打卡")
  assert.deepEqual(requestedEnds({ shift: day, inAt: "2026-12-07T05:58:00+08:00", outAt: null }, "2026-12-07"), ["上班 07:06 → 05:58"])
  assert.deepEqual(requestedEnds({ shift: night, inAt: null, outAt: "2026-12-07T22:10:00Z" }, "2026-12-07"), ["下班 缺卡 → 次日 06:10"])
  assert.deepEqual(requestedEnds({ shift: { kind: "work" }, inAt: null, outAt: "2026-12-07T09:10:00Z" }, "2026-12-07"), ["下班 未判定 → 17:10"])
  assert.equal(taipeiClock("2026-12-07T22:10:00Z"), "06:10")
})

test("only well formed reviews reach the database", () => {
  const review = { action: "approvalReview", caseId: "7", decision: "approve", position: 2, reason: " 同意 " }
  assert.deepEqual(parseApprovalCasePost(review), { ...review, reason: "同意" })
  assert.deepEqual(parseApprovalCasePost({ ...review, hospitalAction: "notify" }), { ...review, reason: "同意", hospitalAction: "notify" })
  assert.deepEqual(parseApprovalCasePost({ ...review, decision: "return", reason: "請補原因" }),
    { ...review, decision: "return", reason: "請補原因" })
  assert.equal(parseApprovalCasePost({ ...review, decision: "return", reason: " " }), null)
  assert.equal(parseApprovalCasePost({ ...review, decision: "reject", hospitalAction: "approve" }), null)
  assert.equal(parseApprovalCasePost({ ...review, decision: "withdraw" }), null)
  assert.equal(parseApprovalCasePost({ ...review, position: 0 }), null)
  assert.equal(parseApprovalCasePost({ ...review, position: "2" }), null)
  assert.equal(parseApprovalCasePost({ ...review, reason: "字".repeat(501) }), null)
  assert.equal(parseApprovalCasePost({ ...review, hospitalAction: "decide" }), null)
  assert.equal(parseApprovalCasePost({ ...review, extra: true }), null)
  assert.equal(parseApprovalCasePost({ action: "approvalInbox", type: "punch_correction" }), null)
})

test("the ends around a break are named by the roster, bounded by their parts and listed in order", () => {
  const item = { date: "2026-12-23", shift: split, apply: ["out1" as const], pending: { in1: "5" } }
  assert.deepEqual(correctionEnds(item), [
    { end: "out1", label: "12:00 下班缺卡", tone: "issue" }, { end: "in1", label: "17:00 上班補打卡簽核中", tone: "notice" }])
  assert.deepEqual(judgedEnds(split, "2026-12-23"),
    ["上班：07:55 準時", "12:00 下班：缺卡", "17:00 上班：17:09 遲到 9 分鐘", "下班：21:02 準時"])
  const { in: clockIn, out1, in1, out } = correctionBounds(split)
  assert.deepEqual([clockIn, out1, in1, out].map((range) => [taipeiClock(range!.min), taipeiClock(range!.max)]),
    [["06:00", "12:00"], ["08:00", "17:00"], ["12:00", "21:00"], ["17:00", "01:00"]])
  assert.equal(resolveCorrectionEnd("out1", "12:01", split), "2026-12-23T12:01")
  assert.equal(resolveCorrectionEnd("in1", "11:59", split), null)
  assert.equal(resolveCorrectionEnd("out2", "12:01", split), null)
})

test("the form checks the ends around a break against their parts and each other", () => {
  const item = { date: "2026-12-23", shift: split }
  const later = new Date(at("23:00"))
  const filled = (ends: CorrectionInput["ends"]) => correctionProblems({ ends, reason: "忘記打卡" }, item, later)
  assert.deepEqual(filled({ out1: { on: true, time: "12:01" }, in1: { on: true, time: "16:58" } }), {})
  assert.deepEqual(filled({ out1: { on: false, time: "12:01" } }), { ends: "請選擇要補打卡的上班或下班。" })
  assert.deepEqual(filled({ out1: { on: true, time: null } }), { out1: "請輸入 12:00 下班時間。" })
  assert.deepEqual(filled({ out1: { on: true, time: "17:01" } }), { out1: "12:00 下班時間要在 08:00 到 17:00 之間。" })
  assert.deepEqual(filled({ in: { on: true, time: "12:30" } }), { in: "上班時間要在 06:00 到 12:00 之間。" })
  assert.deepEqual(filled({ out1: { on: true, time: "16:00" }, in1: { on: true, time: "15:00" } }),
    { in1: "17:00 上班時間要晚於 12:00 下班時間。" })
  assert.deepEqual(correctionProblems({ ends: { in1: { on: true, time: "17:00" } }, reason: "x" }, item, new Date(at("16:00"))),
    { in1: "補打卡時間不能晚於現在。" })
})

test("a correction carries the times around breaks by their number", () => {
  const times = postedTimes([{ end: "in", at: "2026-12-23T07:58" }, { end: "out1", at: "2026-12-23T12:01" },
    { end: "in1", at: "2026-12-23T16:58" }, { end: "out2", at: "2026-12-23T20:00" }])
  assert.deepEqual(times, { inAt: "2026-12-23T07:58",
    breaks: [{ no: 1, outAt: "2026-12-23T12:01", inAt: "2026-12-23T16:58" }, { no: 2, outAt: "2026-12-23T20:00" }] })
  assert.deepEqual(postedTimes([{ end: "out", at: "2026-12-23T21:00" }]), { outAt: "2026-12-23T21:00" })
  const post = { action: "correctionSubmit", date: "2026-12-23", reason: "忘記打卡" }
  assert.deepEqual(parseCorrectionPost({ ...post, ...times }), { ...post, ...times })
  assert.deepEqual(parseCorrectionPost({ ...post, breaks: [{ no: 1, inAt: "2026-12-23T16:58" }] }),
    { ...post, breaks: [{ no: 1, inAt: "2026-12-23T16:58" }] })
  for (const breaks of [[], {}, null, [1], [{ no: 1 }], [{ no: 0, inAt: "2026-12-23T16:58" }], [{ no: "1", inAt: "2026-12-23T16:58" }],
    [{ no: 1, inAt: "16:58" }], [{ no: 1, inAt: "2026-12-23T16:58", extra: 1 }],
    [{ no: 1, inAt: "2026-12-23T16:58" }, { no: 1, outAt: "2026-12-23T12:01" }]]) {
    assert.equal(parseCorrectionPost({ ...post, inAt: "2026-12-23T07:58", breaks }), null)
  }

  const asked = { shift: split, inAt: null, outAt: at("21:00"),
    breaks: [{ no: 1, start: at("12:00"), end: at("17:00"), outAt: at("12:01"), inAt: at("16:58") }] }
  assert.deepEqual(requestedEnds(asked, "2026-12-23"),
    ["12:00 下班：缺卡 → 12:01", "17:00 上班：17:09 → 16:58", "下班：21:02 → 21:00"])
  assert.equal(endsText(askedEnds(asked, "2026-12-23").map(({ label }) => label)), " 12:00 下班、17:00 上班與下班")
  assert.equal(endsText(["上班", "下班"]), "上班與下班")
  assert.equal(endsText(["上班"]), "上班")
})

const overtimePost = {
  action: "correctionSubmit", date: "2026-12-22", overtimeCaseId: "31", outAt: "2026-12-22T19:00", reason: "忘記打卡",
}

test("a correction of overtime names its case and has no breaks", () => {
  assert.deepEqual(parseCorrectionPost(overtimePost), overtimePost)
  assert.deepEqual(parseCorrectionPost({ ...overtimePost, inAt: "2026-12-22T17:00", previousCaseId: "40" }),
    { ...overtimePost, inAt: "2026-12-22T17:00", previousCaseId: "40" })
  assert.equal(parseCorrectionPost({ ...overtimePost, breaks: [{ no: 1, inAt: "2026-12-22T17:58" }] }), null)
  assert.equal(parseCorrectionPost({ ...overtimePost, outAt: undefined }), null)
  for (const overtimeCaseId of ["0", "x", 31, null]) assert.equal(parseCorrectionPost({ ...overtimePost, overtimeCaseId }), null)
})

const overtime = (changes: Partial<OvertimeCorrectionItem["result"]>): OvertimeCorrectionItem => ({
  caseId: "31", date: "2026-12-22", startsAt: "2026-12-22T17:00:00+08:00", endsAt: "2026-12-22T19:00:00+08:00",
  result: { state: "counted", minutes: 107, inAt: null, inCorrected: false, outAt: "2026-12-22T18:47:00+08:00", outCorrected: false,
    earlyMinutes: 0, lateMinutes: 0, apply: ["out"], pending: {}, ...changes },
})

test("overtime lists the ends that need a punch, against the time approved", () => {
  const early = overtimeCorrection(overtime({}))
  assert.equal(early.date, "2026-12-22")
  assert.equal(early.overtimeCaseId, "31")
  assert.deepEqual(correctionPoints(early).map(({ key }) => key), ["out"])
  assert.deepEqual(correctionEnds(early), [{ end: "out", label: "下班 18:47，早於核准時段 13 分鐘", tone: "issue" }])
  const missing = overtimeCorrection(overtime({ state: "missing", minutes: 0, inAt: "2026-12-22T17:12:30+08:00", outAt: null, apply: ["in", "out"] }))
  assert.deepEqual(correctionEnds(missing), [
    { end: "in", label: "上班 17:12，晚於核准時段 12 分鐘", tone: "issue" },
    { end: "out", label: "缺下班卡", tone: "issue" },
  ])
  assert.deepEqual(correctionEnds(overtimeCorrection(overtime({ outAt: null, apply: [], pending: { out: "9" } }))),
    [{ end: "out", label: "下班補打卡簽核中", tone: "notice" }])
})

test("a corrected time of overtime stays around the time approved", () => {
  const item = overtimeCorrection(overtime({ state: "missing", outAt: null, apply: ["in", "out"] }))
  const check = (inTime: string, outTime: string) => correctionProblems(
    { ends: { in: { on: true, time: inTime }, out: { on: true, time: outTime } }, reason: "忘記打卡" }, item, new Date("2026-12-23T12:00:00+08:00"))
  assert.deepEqual(check("16:58", "19:03"), {})
  assert.equal(check("14:59", "19:03").in, "上班時間要在加班開始前 2 小時到加班結束之間。")
  assert.equal(check("16:58", "23:01").out, "下班時間要在加班開始後到加班結束後 4 小時之間。")
})

test("overtime past midnight is listed on the day it starts", () => {
  const item = overtimeCorrection({ ...overtime({ outAt: null, state: "missing" }), date: "2026-12-21",
    startsAt: "2026-12-22T00:30:00+08:00", endsAt: "2026-12-22T02:00:00+08:00" })
  assert.equal(item.date, "2026-12-22")
  assert.deepEqual(askedOvertimeEnds({ inAt: null, outAt: "2026-12-22T18:10:00Z" }, "2026-12-22T17:00:00+08:00"), ["補下班 次日 02:10"])
  assert.deepEqual(askedOvertimeEnds({ inAt: "2026-12-22T16:58:00+08:00", outAt: "2026-12-22T19:02:00+08:00" }, "2026-12-22T17:00:00+08:00"),
    ["補上班 16:58", "補下班 19:02"])
})
