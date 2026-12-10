import assert from "node:assert/strict"
import test from "node:test"

import type { AttendanceShift } from "./attendance"
import { correctionBounds, correctionEnds, correctionProblems, correctionStatusLabels, correctionTimeNote, judgedEnd, parseCorrectionPost,
  parseApprovalCasePost, requestedEnd, resolveCorrectionTime, taipeiClock, type CorrectionInput } from "./punch-correction"

const iso = (value: string) => new Date(value).toISOString()

const shift = (start: string, end: string, changes: Partial<AttendanceShift> = {}): AttendanceShift => ({
  kind: "work", code: "A", name: "A 班", segments: [{ start, end }], start, end, phase: "closed",
  in: { state: "late", at: "2026-12-07T07:06:00+08:00", minutes: 66 }, out: { state: "missing" },
  ...changes,
})

const day = shift("2026-12-07T06:00:00+08:00", "2026-12-07T17:00:00+08:00")
const night = shift("2026-12-07T22:00:00+08:00", "2026-12-08T06:00:00+08:00")
const now = new Date("2026-12-10T09:00:00+08:00")

const input = (changes: Partial<CorrectionInput> = {}): CorrectionInput => ({
  in: true, inTime: "06:00", out: true, outTime: "17:00", reason: "忘記打卡", ...changes,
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
  assert.deepEqual(correctionProblems(input(), day, now), {})
  assert.deepEqual(correctionProblems(input({ out: false, outTime: null }), day, now), {})
  assert.deepEqual(correctionProblems(input({ in: false, out: false }), day, now), { ends: "請選擇要補打卡的上班或下班。" })
  assert.deepEqual(correctionProblems(input({ inTime: null }), day, now), { in: "請輸入上班時間。" })
  assert.deepEqual(correctionProblems(input({ outTime: null }), day, now), { out: "請輸入下班時間。" })
  assert.deepEqual(correctionProblems(input({ inTime: "03:59" }), day, now),
    { in: "上班時間要在班次開始前 2 小時到班次結束之間。" })
  assert.deepEqual(correctionProblems(input({ outTime: "21:01" }), day, now),
    { out: "下班時間要在班次開始後到班次結束後 4 小時之間。" })
  assert.deepEqual(correctionProblems(input({ inTime: "16:00", outTime: "15:00" }), day, now),
    { in: "上班時間要早於下班時間。" })
  assert.deepEqual(correctionProblems(input(), day, new Date("2026-12-07T10:00:00+08:00")),
    { out: "補打卡時間不能晚於現在。" })
  assert.deepEqual(correctionProblems(input({ reason: " 　\n" }), day, now), { reason: "請填寫原因。" })
  assert.deepEqual(correctionProblems(input({ reason: "字".repeat(201) }), day, now), { reason: "原因最多 200 字。" })
  assert.deepEqual(correctionProblems(input({ reason: ` ${"字".repeat(200)}　` }), day, now), {})
  // An end left unticked is not checked.
  assert.deepEqual(correctionProblems(input({ out: false, outTime: "03:00" }), day, now), {})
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
  assert.equal(parseCorrectionPost({ action: "corrections", month: "2026-12" }), null)
  assert.equal(parseCorrectionPost(null), null)
  assert.equal(parseCorrectionPost([submit]), null)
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
    submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回",
  })
})

test("an end reads as judged, and as asked for", () => {
  assert.equal(judgedEnd("in", day.in, "2026-12-07"), "上班 07:06 遲到 66 分鐘")
  assert.equal(judgedEnd("out", day.out, "2026-12-07"), "下班 缺卡")
  assert.equal(judgedEnd("in", { state: "ok", at: "2026-12-07T05:58:00+08:00", corrected: true }, "2026-12-07"), "上班 05:58 補打卡")
  assert.equal(judgedEnd("out", undefined, "2026-12-07"), "下班 未判定")
  assert.equal(requestedEnd("in", day.in, "2026-12-07T05:58:00+08:00", "2026-12-07"), "上班 07:06 → 05:58")
  assert.equal(requestedEnd("out", night.out, "2026-12-07T22:10:00Z", "2026-12-07"), "下班 缺卡 → 次日 06:10")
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
