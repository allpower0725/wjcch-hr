import assert from "node:assert/strict"
import test from "node:test"
import { checkOutcome, emailLogTime, parseEmailLogRequest, retryText, runMethod, runOutcome, type EmailLogMessage,
  type EmailLogRun } from "./email-log"

const run = (fields: Partial<EmailLogRun> = {}): EmailLogRun => ({
  runId: "7", trigger: "schedule", operator: null, startedAt: "2026-12-18T03:00:04Z", finishedAt: "2026-12-18T03:00:09Z",
  found: 3, sent: 2, failed: 1, noEmail: 4, failure: null, ...fields,
})

const message = (fields: Partial<EmailLogMessage> = {}): EmailLogMessage => ({
  messageId: "9", runId: "7", status: "sent", createdAt: "2026-12-18T03:00:05Z", sentAt: "2026-12-18T03:00:06Z",
  address: "head@example.test", subject: "主旨", error: null, attempts: 0, items: [],
  recipient: { employeeId: 1, employeeNo: "P001", name: "王小明", unit: "資訊組" }, ...fields,
})

test("reads the page's requests and refuses anything else", () => {
  assert.deepEqual(parseEmailLogRequest({ action: "check" }), { action: "check" })
  assert.deepEqual(parseEmailLogRequest({ action: "log", status: "failed" }), { action: "log", status: "failed", before: null })
  assert.deepEqual(parseEmailLogRequest({ action: "messages", status: "all", before: "123" }),
    { action: "messages", status: "all", before: "123" })
  assert.deepEqual(parseEmailLogRequest({ action: "messages", status: "sent", before: null }),
    { action: "messages", status: "sent", before: null })
  for (const body of [null, [], "check", { action: "send" }, { action: "messages", status: "sending" },
    { action: "messages", status: "all", before: 5 }, { action: "messages", status: "all", before: "1e3" },
    { action: "messages", status: "all", before: "1234567890123456789" }]) {
    assert.equal(parseEmailLogRequest(body), null, JSON.stringify(body))
  }
})

test("shows times in Taipei", () => {
  assert.equal(emailLogTime("2026-12-18T03:05:00Z"), "2026/12/18 11:05")
  assert.equal(emailLogTime("2026-12-18T16:30:00Z"), "2026/12/19 00:30")
})

test("names how each check ran and how it went", () => {
  assert.equal(runMethod(run()), "排程")
  assert.equal(runMethod(run({ trigger: "manual", operator: { employeeNo: "P271", name: "林大華" } })), "立即檢查 · 林大華")
  assert.equal(runOutcome(run()), "找到 3 件、寄出 2 封、失敗 1 封")
  assert.equal(runOutcome(run({ finishedAt: null })), "檢查中")
  assert.equal(runOutcome(run({ failure: "Gmail 帳號驗證失敗（EAUTH）", found: 0, sent: 0, failed: 0 })), "Gmail 帳號驗證失敗（EAUTH）")
  assert.equal(checkOutcome({ runId: "8", found: 2, sent: 2, failed: 0, noEmail: 1, failure: null }), "找到 2 件、寄出 2 封、失敗 0 封")
  assert.equal(checkOutcome({ runId: "8", found: 0, sent: 0, failed: 0, noEmail: 0, failure: "已達 Gmail 每日寄信上限" }),
    "已達 Gmail 每日寄信上限")
})

test("explains each message's tries", () => {
  const item = { key: "case:1:1", kind: "leave" as const, caseId: "1", path: "/approvals?type=leave&case=1", applicant: "陳小美",
    unit: "護理部", submittedAt: null, details: {} }
  assert.equal(retryText(message({ items: [item] })), null)
  assert.equal(retryText(message({ items: [item], attempts: 2 })), "重試 2 次後寄出")
  assert.equal(retryText(message({ status: "failed", attempts: 1, items: [item] })), "第 1 次失敗，事項仍在等待時下次檢查會再寄")
  assert.equal(retryText(message({ status: "failed", attempts: 3, items: [item] })), "已失敗 3 次，不再重寄")
  assert.equal(retryText(message({ status: "failed", attempts: null, items: [] })), "信中事項已在之後的信件重寄")
  assert.equal(retryText(message({ status: "sending", sentAt: null, attempts: 1, items: [item] })), "第 1 次重試")
  assert.equal(retryText(message({ status: "sending", sentAt: null, attempts: 0, items: [item] })), null)
})
