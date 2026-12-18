import assert from "node:assert/strict"
import test from "node:test"

import { runEmailDispatch, type DispatchBegin, type DispatchResult, type DispatchStore, type Mailer } from "./email-dispatch"
import type { ComposedEmail, EmailBatch } from "./email-notifications"

const origin = "https://hr.example.test"
const now = () => new Date("2026-12-18T02:00:00Z")

const message = (messageId: string, to: string): EmailBatch => ({
  messageId, to, name: `收件人${messageId}`, items: [{
    key: `case:${messageId}:1`, kind: "profile_change", caseId: messageId, path: `/approvals?type=profile&case=${messageId}`,
    applicant: "王小明", unit: "資訊組", submittedAt: "2026-12-17T09:00:00+08:00", details: { section: "contact" },
  }],
})

function fakeStore(begun: DispatchBegin) {
  const calls = { begin: [] as (string | null)[], finish: [] as { runId: string; results: DispatchResult[] }[] }
  const store: DispatchStore = {
    async begin(failure) {
      calls.begin.push(failure)
      if ("status" in begun) return begun
      return failure ? { runId: "9", found: 0, noEmail: 0, failure, messages: [] } : begun
    },
    async finish(runId, results) {
      calls.finish.push({ runId, results })
      return { runId, found: 2, sent: results.filter((result) => result.ok).length,
        failed: results.filter((result) => !result.ok).length, noEmail: 1, failure: null }
    },
  }
  return { store, calls }
}

function fakeMailer(failures: Record<string, unknown> = {}, refuse?: unknown) {
  const sent: { to: string; email: ComposedEmail }[] = []
  let closed = false
  const mailer: Mailer = {
    async verify() { if (refuse) throw refuse },
    async send(to, email) {
      if (failures[to]) throw failures[to]
      sent.push({ to, email })
      return `<${to}>`
    },
    close() { closed = true },
  }
  return { mailer, sent, closed: () => closed }
}

const twoMessages: DispatchBegin = { runId: "5", found: 2, noEmail: 1, failure: null,
  messages: [message("11", "a@example.test"), message("12", "b@example.test")] }

test("stops before begin when Gmail refuses the login", async () => {
  const { store, calls } = fakeStore(twoMessages)
  const { mailer, sent, closed } = fakeMailer({}, Object.assign(new Error("Invalid login: secret"), { code: "EAUTH", responseCode: 535 }))
  const result = await runEmailDispatch(store, mailer, origin, now)
  const reason = "Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD（EAUTH 535）"
  assert.deepEqual(calls.begin, [reason])
  assert.deepEqual(calls.finish, [])
  assert.deepEqual(sent, [])
  assert.deepEqual(result, { runId: "9", found: 0, sent: 0, failed: 0, noEmail: 0, failure: reason })
  assert.ok(closed())
})

test("sends each message and reports the results", async () => {
  const { store, calls } = fakeStore(twoMessages)
  const { mailer, sent, closed } = fakeMailer()
  const result = await runEmailDispatch(store, mailer, origin, now)
  assert.deepEqual(calls.begin, [null])
  assert.deepEqual(sent.map((item) => item.to), ["a@example.test", "b@example.test"])
  assert.deepEqual(calls.finish, [{ runId: "5", results: [
    { messageId: "11", ok: true, subject: "【人資工作台】個人資料申請待您審核：王小明", providerId: "<a@example.test>" },
    { messageId: "12", ok: true, subject: "【人資工作台】個人資料申請待您審核：王小明", providerId: "<b@example.test>" },
  ] }])
  assert.deepEqual(result, { runId: "5", found: 2, sent: 2, failed: 0, noEmail: 1, failure: null })
  assert.ok(sent[0].email.html.includes(`${origin}/approvals?type=profile&amp;case=11`))
  assert.ok(closed())
})

test("records one failure and keeps sending", async () => {
  const { store, calls } = fakeStore(twoMessages)
  const { mailer, sent } = fakeMailer({ "a@example.test": Object.assign(new Error("bad"), { code: "EENVELOPE" }) })
  const result = await runEmailDispatch(store, mailer, origin, now)
  assert.deepEqual(sent.map((item) => item.to), ["b@example.test"])
  assert.deepEqual(calls.finish[0].results, [
    { messageId: "11", ok: false, subject: "【人資工作台】個人資料申請待您審核：王小明", error: "收件地址無效（EENVELOPE）" },
    { messageId: "12", ok: true, subject: "【人資工作台】個人資料申請待您審核：王小明", providerId: "<b@example.test>" },
  ])
  assert.deepEqual(result, { runId: "5", found: 2, sent: 1, failed: 1, noEmail: 1, failure: null })
})

test("finishes the run when there is nothing to send", async () => {
  const { store, calls } = fakeStore({ runId: "6", found: 0, noEmail: 3, failure: null, messages: [] })
  const { mailer, sent } = fakeMailer()
  await runEmailDispatch(store, mailer, origin, now)
  assert.deepEqual(calls.finish, [{ runId: "6", results: [] }])
  assert.deepEqual(sent, [])
})

test("leaves the rest for the next check when time runs out", async () => {
  const { store, calls } = fakeStore(twoMessages)
  const { mailer, sent } = fakeMailer()
  const times = [0, 0, 46_000]
  const clock = () => new Date(Date.parse("2026-12-18T02:00:00Z") + (times.shift() ?? 46_000))
  const result = await runEmailDispatch(store, mailer, origin, clock, 45_000)
  assert.deepEqual(sent.map((item) => item.to), ["a@example.test"])
  assert.deepEqual(calls.finish[0].results[1], { messageId: "12", ok: false,
    subject: "【人資工作台】個人資料申請待您審核：王小明", error: "本次檢查時間不足，下次檢查再寄" })
  assert.deepEqual(result, { runId: "5", found: 2, sent: 1, failed: 1, noEmail: 1, failure: null })
})

test("tries finish once more when the database drops", async () => {
  const { store, calls } = fakeStore(twoMessages)
  const finish = store.finish
  let dropped = false
  store.finish = async (runId, results) => {
    if (!dropped) { dropped = true; throw new Error("connection terminated") }
    return finish(runId, results)
  }
  const { mailer, sent } = fakeMailer()
  const result = await runEmailDispatch(store, mailer, origin, now)
  assert.equal(sent.length, 2)
  assert.equal(calls.finish.length, 1)
  assert.deepEqual(result, { runId: "5", found: 2, sent: 2, failed: 0, noEmail: 1, failure: null })
})

test("passes a begin error through", async () => {
  const { store, calls } = fakeStore({ status: 403, error: "此功能限系統管理者使用。" })
  const { mailer, sent } = fakeMailer()
  assert.deepEqual(await runEmailDispatch(store, mailer, origin, now), { status: 403, error: "此功能限系統管理者使用。" })
  assert.deepEqual(calls.finish, [])
  assert.deepEqual(sent, [])
})
