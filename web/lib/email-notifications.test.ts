import assert from "node:assert/strict"
import test from "node:test"

import { composeEmail, emailCards, failureReason, qrContentId, type EmailBatch, type EmailItem } from "./email-notifications"
import { leaveTypeLabels } from "./leave-request"

const origin = "https://hr.example.test"
const now = new Date("2026-12-18T02:05:00Z")

const item = (fields: Partial<EmailItem> & Pick<EmailItem, "key" | "kind" | "details">): EmailItem => ({
  caseId: "1", path: "/approvals?type=leave&case=1", applicant: "王小明", unit: "資訊組",
  submittedAt: "2026-12-17T09:00:00+08:00", ...fields,
})

const leaveItem = item({
  key: "case:1:1", kind: "leave", caseId: "1", path: "/approvals?type=leave&case=1",
  details: { type: "personal", startsAt: "2026-12-25T08:00:00+08:00", endsAt: "2026-12-25T12:00:00+08:00", minutes: 240,
    late: false, substitute: "李小華" },
})
const correctionItem = item({
  key: "case:2:1", kind: "punch_correction", caseId: "2", path: "/approvals?type=corrections&case=2",
  details: { date: "2026-12-17", shift: { kind: "work", name: "白班", segments: [
    { start: "2026-12-17T08:00:00+08:00", end: "2026-12-17T17:00:00+08:00" }] },
  inAt: "2026-12-17T08:05:00+08:00", outAt: null },
})
const swapItem = item({
  key: "case:3:2", kind: "shift_swap", caseId: "3", path: "/approvals?type=leave&case=3",
  details: { date: "2026-12-25", targetDate: "2026-12-27", target: "李小華" },
})
const profileItem = item({
  key: "case:4:1", kind: "profile_change", caseId: "4", path: "/approvals?type=profile&case=4", details: { section: "contact" },
})
const confirmItem = item({
  key: "case:5:1", kind: "leave_confirm", caseId: "5", path: "/leave?case=5",
  details: { shifts: [{ date: "2026-12-25", day: { kind: "work", code: "D", name: "白班",
    start: "2026-12-25T08:00:00+08:00", end: "2026-12-25T17:00:00+08:00" } }] },
})
const rosterSend = (key: string, member: string) => item({
  key, kind: "roster_send", caseId: null, path: "/approvals?month=2027-01&unit=15#review-stage-title", applicant: member,
  details: { unitId: 15, month: "2027-01", member },
})
const rosterApprove = item({
  key: "roster_case:9:2", kind: "roster_approve", caseId: "9", path: "/approvals?month=2027-01&case=9&from=inbox",
  applicant: "陳組長", unit: "護理部", details: { month: "2027-01", units: ["內科病房", "外科病房"] },
})

const batch = (...items: EmailItem[]): EmailBatch => ({ messageId: "7", to: "head@example.test", name: "林主任", items })

test("uses the item label for a single item", () => {
  assert.equal(composeEmail(batch(leaveItem), origin, now).subject, "【人資工作台】請假申請待您簽核：王小明")
  assert.equal(composeEmail(batch(rosterSend("roster_submission:1", "王小明")), origin, now).subject,
    "【人資工作台】班表待您送出：資訊組 2027 年 1 月")
  assert.equal(composeEmail(batch(rosterApprove), origin, now).subject, "【人資工作台】班表待您簽核：護理部 2027 年 1 月")
  assert.equal(composeEmail(batch(confirmItem), origin, now).subject, "【人資工作台】代班待您確認：王小明")
  const email = composeEmail(batch(leaveItem), origin, now)
  assert.match(email.text, /^林主任 您好：/)
  assert.ok(email.text.includes("以下事項等待您處理（台北時間 2026/12/18 10:05）"))
})

const progress = (of: string, state: string, details: object, extra: object = {}) => item({
  key: `progress:case:${of}:${state}`, kind: "progress", caseId: "8", path: `/overtime?case=8`,
  details: { of, state, step: null, next: null, at: "2026-12-18T09:30:00+08:00", details, ...extra },
})
const overtimeDetails = { startsAt: "2026-12-17T17:00:00+08:00", endsAt: "2026-12-17T19:00:00+08:00", minutes: 120,
  compensation: "comp_leave", late: false, overDay: false, overMonth: false }

test("tells the applicant where a request stands", () => {
  const approved = composeEmail(batch(progress("overtime", "approved", overtimeDetails)), origin, now)
  assert.equal(approved.subject, "【人資工作台】您的加班申請已核准")
  assert.ok(approved.text.includes("您送出的申請有新進度（台北時間 2026/12/18 10:05）"))
  assert.ok(approved.text.includes(["■ 您的申請有新進度", "・加班申請：已核准", "  時間：12/17（四）17:00–19:00"].join("\n")), approved.text)
  assert.ok(approved.text.includes(`開啟這件：${origin}/overtime?case=8`))
  assert.ok(!approved.text.includes("等待您處理") && !approved.html.includes("等待您處理"))

  const step = composeEmail(batch(progress("overtime", "progress", overtimeDetails, { step: 1, next: "林主任" })), origin, now)
  assert.equal(step.subject, "【人資工作台】您的加班申請第 1 關已核准")
  assert.ok(step.text.includes("  下一位：林主任"))
})

test("points to the page for why a request came back", () => {
  for (const [state, label] of [["returned", "已退回"], ["rejected", "已駁回"], ["declined", "對方不同意"]]) {
    const email = composeEmail(batch(progress("shift_swap", state, swapItem.details, { reason: "人力不足" })), origin, now)
    assert.equal(email.subject, `【人資工作台】您的調班申請${label}`)
    assert.ok(email.text.includes("原因請開啟這件查看。") && !email.text.includes("人力不足") && !email.html.includes("人力不足"))
  }
})

test("names the rosters that took effect", () => {
  const own = composeEmail(batch(progress("roster_member", "effective", { month: "2027-01", unitId: 15 })), origin, now)
  assert.equal(own.subject, "【人資工作台】您的 2027 年 1 月個人班表已生效")
  const unit = composeEmail(batch(progress("roster_unit", "effective", { month: "2027-01", units: ["內科病房", "外科病房"] })), origin, now)
  assert.ok(unit.text.includes("・2027 年 1 月單位班表：已生效\n  送審單位：內科病房、外科病房"))
  assert.ok(!unit.text.includes("送出人"))
})

test("describes every kind of request that can have progress", () => {
  const all: [string, object, string][] = [
    ["punch_correction", correctionItem.details, "補打卡申請"], ["leave", leaveItem.details, "請假申請"],
    ["profile_change", profileItem.details, "個人資料修改申請"],
    ["leave_cancel", { type: "personal", byDay: false, startsAt: "2026-12-25T08:00:00+08:00", endsAt: null,
      beforeEndsAt: "2026-12-25T12:00:00+08:00", minutes: 240, substitute: null }, "銷假申請"],
    ["overtime_correction", { overtime: overtimeDetails, inAt: "2026-12-17T17:00:00+08:00", outAt: null }, "加班補打卡申請"],
  ]
  for (const [of, details, name] of all) {
    const [card] = emailCards([progress(of, "approved", details)])
    assert.equal(card.title, `${name}：已核准`)
    assert.ok(card.facts.length > 0 && card.facts.every((fact) => !/undefined|NaN|null/.test(fact)), card.facts.join())
  }
})

test("keeps what waits before the progress and counts both", () => {
  const news = progress("overtime", "approved", overtimeDetails)
  const mixed = composeEmail(batch(news, leaveItem), origin, now)
  assert.equal(mixed.subject, "【人資工作台】有 1 件事項待您處理、1 件申請有新進度")
  assert.ok(mixed.text.indexOf("■ 待您簽核") < mixed.text.indexOf("■ 您的申請有新進度"))
  assert.ok(mixed.text.includes("以下事項等待您處理，另有您送出的申請的新進度"))
  assert.equal(composeEmail(batch(news, { ...news, key: "other" }), origin, now).subject, "【人資工作台】您有 2 件申請有新進度")
})

test("counts cards after merging roster submissions", () => {
  const email = composeEmail(batch(rosterSend("roster_submission:1", "王小明"), correctionItem,
    rosterSend("roster_submission:2", "李小華"), rosterSend("roster_submission:3", "陳大文")), origin, now)
  assert.equal(email.subject, "【人資工作台】有 2 件事項待您處理")
  assert.ok(email.html.includes("王小明、李小華、陳大文"))
  assert.equal(email.html.split(">開啟這件</a>").length - 1, 2)
  assert.ok(email.html.includes("aria-label=\"開啟這件：補打卡 · 王小明（資訊組）\""))
})

test("orders the sections", () => {
  const email = composeEmail(batch(rosterSend("roster_submission:1", "王小明"), confirmItem, leaveItem), origin, now)
  const positions = ["待您簽核", "待您確認", "待您送出班表"].map((title) => email.html.indexOf(title))
  assert.ok(positions.every((position) => position >= 0))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  const only = composeEmail(batch(confirmItem), origin, now)
  assert.ok(!only.html.includes("待您簽核") && !only.html.includes("待您送出班表") && only.html.includes("待您確認"))
})

test("writes each kind's key facts", () => {
  const long = composeEmail(batch({ ...leaveItem, details: { type: "maternity", startsAt: "2027-03-01T00:00:00+08:00",
    endsAt: "2027-04-26T00:00:00+08:00", minutes: 0, byDay: true, days: 56, late: false, substitute: null } }), origin, now).text
  assert.ok(long.includes("長假：3 月 1 日（一） – 4 月 25 日（日）"))
  assert.ok(long.includes("天數：共 56 天"))
  assert.ok(!long.includes("時數"))
  const leave = composeEmail(batch(leaveItem), origin, now).text
  for (const fact of ["事假", "12/25（五）08:00–12:00", "4 小時", "李小華"]) assert.ok(leave.includes(fact), fact)
  assert.ok(composeEmail(batch(swapItem), origin, now).text.includes("12/25（五）王小明 ↔ 12/27（日）李小華"))
  const ownDay = { ...swapItem, details: { ...swapItem.details, target: null } }
  assert.ok(composeEmail(batch(ownDay), origin, now).text.includes("12/25（五）王小明 → 12/27（日）\n"))
  assert.ok(composeEmail(batch(profileItem), origin, now).text.includes("聯絡方式"))
  const correction = composeEmail(batch(correctionItem), origin, now).text
  assert.ok(correction.includes("12/17（四）") && correction.includes("補上班 08:05") && !correction.includes("補下班"))
  const split = composeEmail(batch({ ...correctionItem, details: { ...correctionItem.details, inAt: null,
    breaks: [{ no: 1, start: "2026-12-17T12:00:00+08:00", end: "2026-12-17T17:00:00+08:00", outAt: "2026-12-17T12:01:00+08:00", inAt: null }] } }),
  origin, now).text
  assert.ok(split.includes("補 12:00 下班卡 12:01") && !split.includes("補上班"))
  const roster = composeEmail(batch(rosterApprove), origin, now).text
  assert.ok(roster.includes("內科病房、外科病房") && roster.includes("陳組長"))
  const bare = composeEmail(batch({ ...correctionItem, details: {} }), origin, now).text
  assert.ok(bare.includes("補打卡 · 王小明（資訊組）") && !bare.includes("NaN") && !bare.includes("undefined"))
})

test("hides the leave type from a substitute", () => {
  const email = composeEmail(batch(confirmItem), origin, now)
  for (const label of Object.values(leaveTypeLabels)) {
    assert.ok(!email.html.includes(label) && !email.text.includes(label), label)
  }
  assert.ok(email.text.includes("12/25（五）白班 08:00–17:00"))
})

test("links to the case and the home page", () => {
  const email = composeEmail(batch(leaveItem, profileItem), origin, now)
  for (const href of [`${origin}/approvals?type=leave&amp;case=1`, `${origin}/approvals?type=profile&amp;case=4`, `${origin}/`]) {
    assert.ok(email.html.includes(`href="${href}"`), href)
  }
  for (const url of [`${origin}/approvals?type=leave&case=1`, `${origin}/approvals?type=profile&case=4`, `${origin}/`]) {
    assert.ok(email.text.includes(url), url)
  }
  assert.ok(email.html.includes(`src="cid:${qrContentId}"`))
  for (const words of ["人資工作台首頁", "用手機掃描開啟人資工作台", "此信由系統自動寄出，請勿直接回覆。", "電子郵件有誤請至「個人資料」修改。"]) {
    assert.ok(email.html.includes(words) && email.text.includes(words), words)
  }
})

test("escapes names in the HTML", () => {
  const email = composeEmail({ ...batch({ ...leaveItem, applicant: "<b>&王</b>" }), name: "林\"主任\"" }, origin, now)
  assert.ok(email.html.includes("&lt;b&gt;&amp;王&lt;/b&gt;") && !email.html.includes("<b>&王</b>"))
  assert.ok(email.html.includes("林&quot;主任&quot;"))
  assert.ok(email.text.includes("<b>&王</b>"))
  assert.equal(email.subject, "【人資工作台】請假申請待您簽核：<b>&王</b>")
})

test("explains failures in Chinese", () => {
  const failure = (fields: Record<string, unknown>) => failureReason(Object.assign(new Error("app password abcd efgh ijkl mnop"), fields))
  assert.equal(failure({ code: "EAUTH", responseCode: 535 }), "Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD（EAUTH 535）")
  assert.equal(failure({ code: "EENVELOPE" }), "收件地址無效（EENVELOPE）")
  assert.equal(failure({ code: "EMESSAGE", responseCode: 550, command: "RCPT TO", response: "550 5.1.1 The email account does not exist" }),
    "收件地址無效（EMESSAGE 550）")
  assert.equal(failure({ code: "EMESSAGE", responseCode: 550, command: "DATA", response: "550 5.4.5 Daily user sending limit exceeded" }),
    "已達 Gmail 每日寄信上限（EMESSAGE 550）")
  for (const code of ["ETIMEDOUT", "ECONNECTION", "ESOCKET"]) assert.equal(failure({ code }), `無法連線到 Gmail（${code}）`)
  assert.equal(failure({ code: "ECONFIG" }), "尚未設定 GMAIL_USER 或 GMAIL_APP_PASSWORD（ECONFIG）")
  assert.equal(failure({ code: "EPROTOCOL", responseCode: 451 }), "寄送失敗（EPROTOCOL 451）")
  assert.equal(failureReason("boom"), "寄送失敗")
  assert.equal(failure({ code: "abcd efgh ijkl mnop" }), "寄送失敗")
  assert.ok(!failure({ code: "EAUTH" }).includes("abcd"))
})

test("銷假 names the leave before and after, and asks a 代班人 to agree without saying why", () => {
  const details = { type: "maternity", byDay: true, startsAt: "2026-12-22T00:00:00+08:00", endsAt: "2027-01-15T00:00:00+08:00",
    beforeEndsAt: "2027-02-01T00:00:00+08:00", days: 17, minutes: 0, substitute: null }
  const sent = item({ key: "case:11:1", kind: "leave_cancel", caseId: "11", path: "/approvals?type=leave&case=11", details })
  const email = composeEmail(batch(sent), origin, now)
  assert.equal(email.subject, "【人資工作台】銷假待您簽核：王小明")
  assert.deepEqual(emailCards([sent])[0].facts, ["假別：產假", "原請假：2026 年 12 月 22 日（二） – 2027 年 1 月 31 日（日）",
    "銷假後：2026 年 12 月 22 日（二） – 2027 年 1 月 14 日（四）", "取消天數：共 17 天"])
  const whole = item({ ...sent, details: { type: "sick", byDay: false, startsAt: "2026-12-25T08:00:00+08:00", endsAt: null,
    beforeEndsAt: "2026-12-25T17:00:00+08:00", days: null, minutes: 480, substitute: "陳美玲" } })
  assert.deepEqual(emailCards([whole])[0].facts, ["假別：病假", "原請假：12 月 25 日（五）08:00–17:00", "銷假後：全部銷假",
    "取消時數：8 小時", "代班人：陳美玲"])

  const confirm = item({ ...confirmItem, kind: "leave_cancel_confirm" })
  const asked = composeEmail(batch(confirm), origin, now)
  assert.equal(asked.subject, "【人資工作台】銷假待您確認：王小明")
  assert.ok(asked.text.includes("■ 待您確認"))
  assert.ok(asked.text.includes("王小明要銷假，不需要您代以下班次，請確認是否同意。"))
  assert.ok(asked.text.includes("2026 年 12 月 25 日（五）白班 08:00–17:00") || asked.text.includes("白班 08:00–17:00"))
})

const overtimeItem = item({
  key: "case:31:1", kind: "overtime", caseId: "31", path: "/approvals?type=overtime&case=31",
  details: { workDate: "2026-12-22", startsAt: "2026-12-22T17:00:00+08:00", endsAt: "2026-12-22T22:30:00+08:00", minutes: 330,
    compensation: "comp_leave", late: true, overDay: true, overMonth: false, reason: "系統更新後異常" },
})
const overtimeCorrectionItem = item({
  key: "case:32:1", kind: "overtime_correction", caseId: "32", path: "/approvals?type=corrections&case=32",
  details: { date: "2026-12-22", overtime: { startsAt: "2026-12-22T17:00:00+08:00", endsAt: "2026-12-22T19:00:00+08:00" },
    inAt: null, outAt: "2026-12-22T19:02:00+08:00", reason: "忘記打卡" },
})

test("overtime lists its time, hours and what it is exchanged for, without the reason", () => {
  const email = composeEmail(batch(overtimeItem), origin, now)
  assert.equal(email.subject, "【人資工作台】加班申請待您簽核：王小明")
  assert.deepEqual(emailCards([overtimeItem])[0].facts,
    ["時間：12/22（二）17:00–22:30", "時數：5 小時 30 分", "換成：補休", "此為事後補申請", "超過上限：單日 12 小時"])
  assert.ok(email.html.includes("待您簽核") && !email.html.includes("系統更新") && !email.text.includes("系統更新"))
  const before = item({ ...overtimeItem, details: { ...overtimeItem.details, compensation: "pay", late: false, overMonth: true } })
  assert.deepEqual(emailCards([before])[0].facts.slice(2), ["換成：加班費", "超過上限：單日 12 小時、每月 46 小時"])
})

test("a correction of overtime names the overtime and the times, without the reason", () => {
  const email = composeEmail(batch(overtimeCorrectionItem), origin, now)
  assert.equal(email.subject, "【人資工作台】加班補打卡待您簽核：王小明")
  assert.deepEqual(emailCards([overtimeCorrectionItem])[0].facts, ["加班：12/22（二）17:00–19:00", "補下班 19:02"])
  assert.ok(email.html.includes("加班補打卡 · 王小明（資訊組）") && !email.html.includes("忘記打卡") && !email.text.includes("忘記打卡"))
})
