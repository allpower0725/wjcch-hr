import assert from "node:assert/strict"
import test from "node:test"

import { parseEmailLogRequest } from "./email-log"
import { lineChannel } from "./line-api"
import { LineError, notFriend, notifyRecipients, outOfLineTime, runLineDispatch, sampleMessages, sendLineSamples, usedUp,
  type LineBegin, type LineChannel, type LineResult, type LineStore } from "./line-dispatch"
import type { LineMessage } from "./line-message"
import { lineSamples } from "./line-samples"

const site = { origin: "https://hr.example.test", liffId: "123-abc" }
const [sample] = lineSamples()
const batch = (messageId: string) => ({ messageId, to: `U${messageId}`, items: [sample] })
const begun: LineBegin = { runId: "5", found: 3, failure: null, messages: ["1", "2", "3"].map(batch) }

function fakeStore(answer: LineBegin = begun) {
  const calls = { begin: [] as (string | null)[], finish: [] as LineResult[][] }
  const store: LineStore = {
    async begin(failure) {
      calls.begin.push(failure)
      return failure ? { runId: "9", found: 0, failure, messages: [] } : answer
    },
    async finish(runId, results) {
      calls.finish.push(results)
      const count = (outcome: string) => results.filter((result) => result.outcome === outcome).length
      return { runId, found: 3, sent: count("sent"), failed: count("failed") + count("postponed"), unreachable: count("unreachable"), failure: null }
    },
  }
  return { store, calls }
}

function fakeLine(change: Partial<LineChannel> = {}) {
  const sent: { to: string; messages: LineMessage[] }[] = []
  const line: LineChannel = {
    remaining: async () => 200, isFriend: async () => true,
    push: async (to, messages) => { sent.push({ to, messages }); return `r${to}` }, ...change,
  }
  return { line, sent }
}

test("a refused token or no messages left is noted and claims nothing", async () => {
  for (const [remaining, reason] of [
    [async () => { throw new LineError(401) }, "LINE 金鑰無效，請檢查 LINE_MESSAGING_ACCESS_TOKEN（401）"],
    [async () => { throw new LineError(0) }, "無法連線到 LINE"], [async () => 0, usedUp],
  ] as const) {
    const { store, calls } = fakeStore()
    const { line, sent } = fakeLine({ remaining })
    assert.deepEqual(await runLineDispatch(store, line, site), { runId: "9", found: 0, sent: 0, failed: 0, unreachable: 0, failure: reason })
    assert.deepEqual([calls.begin, calls.finish, sent], [[reason], [], []])
  }
})

test("each person gets one message, and one failing or out of reach does not stop the others", async () => {
  const { store, calls } = fakeStore()
  const { line, sent } = fakeLine({ isFriend: async (to) => to !== "U1", push: async (to, messages) => {
    if (to === "U2") throw new LineError(400)
    sent.push({ to, messages })
    return "req-3"
  } })
  const summary = await runLineDispatch(store, line, site)
  assert.deepEqual(calls.finish, [[
    { messageId: "1", outcome: "unreachable", headline: "請假申請待您簽核：王小明", error: notFriend },
    { messageId: "2", outcome: "failed", headline: "請假申請待您簽核：王小明", error: "LINE 拒絕了這則訊息（400）" },
    { messageId: "3", outcome: "sent", headline: "請假申請待您簽核：王小明", requestId: "req-3" },
  ]])
  assert.deepEqual(sent.map(({ to, messages }) => [to, messages.length]), [["U3", 1]])
  assert.deepEqual(summary, { runId: "5", found: 3, sent: 1, failed: 1, unreachable: 1, failure: null })
})

test("what the month or the time cannot carry is put off, not failed", async () => {
  const outcomes = async (line: LineChannel, now?: () => number) => {
    const { store, calls } = fakeStore()
    await runLineDispatch(store, line, site, now, 10)
    return calls.finish[0].map(({ outcome, error }) => [outcome, error])
  }
  assert.deepEqual(await outcomes(fakeLine({ remaining: async () => 2 }).line, () => 0),
    [["sent", undefined], ["sent", undefined], ["postponed", usedUp]])
  let clock = 0
  assert.deepEqual(await outcomes(fakeLine().line, () => { clock += 6; return clock }),
    [["sent", undefined], ["postponed", outOfLineTime], ["postponed", outOfLineTime]])
  assert.deepEqual((await outcomes(fakeLine({ push: async () => { throw new LineError(429) } }).line, () => 0))[0],
    ["postponed", "LINE 暫時不接受更多訊息（429）"])
})

test("nothing waiting sends nothing", async () => {
  const { store, calls } = fakeStore({ runId: null, found: 0, failure: null, messages: [] })
  assert.equal((await runLineDispatch(store, fakeLine().line, site) as { runId: null }).runId, null)
  assert.deepEqual(calls.finish, [])
})

test("the samples are one push of two messages within LINE's limits", async () => {
  const messages = sampleMessages(site)
  assert.deepEqual(messages.map(({ contents }) => (contents.contents as unknown[]).length), [12, 6])
  for (const message of messages) assert.ok(Buffer.byteLength(JSON.stringify(message.contents)) < 50_000)
  assert.ok(!JSON.stringify(messages).includes("還有"))
  const { line, sent } = fakeLine()
  assert.deepEqual(await sendLineSamples(line, "Ume", site), { sent: true })
  assert.deepEqual(sent.map(({ to, messages }) => [to, messages.length]), [["Ume", 2]])
  assert.deepEqual(await sendLineSamples(fakeLine({ isFriend: async () => false }).line, "Ume", site),
    { status: 409, error: "您還沒有加官方帳號為好友，或已封鎖。" })
  assert.deepEqual(parseEmailLogRequest({ action: "lineTest", to: "someone" }), { action: "lineTest" })
})

test("who may be told", () => {
  assert.equal(notifyRecipients(undefined), undefined)
  assert.equal(notifyRecipients("  "), undefined)
  assert.equal(notifyRecipients("ALL"), null)
  assert.deepEqual(notifyRecipients("P271, P001"), ["P271", "P001"])
  // `all` counts only on its own, so a slip never tells everyone.
  assert.deepEqual(notifyRecipients("P271 all"), ["P271", "all"])
})

type Call = { url: string; init: RequestInit }
function api(answers: (Response | Error)[]) {
  const calls: Call[] = []
  const line = lineChannel("secret", undefined, (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const answer = answers.shift()!
    if (answer instanceof Error) throw answer
    return answer
  }) as unknown as typeof fetch)
  return { line, calls }
}
const answer = (status: number, body: object = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers })
const keyOf = ({ init }: Call) => (init.headers as Record<string, string>)["X-Line-Retry-Key"]

test("the messages left this month", async () => {
  assert.equal(await api([answer(200, { type: "limited", value: 200 }), answer(200, { totalUsage: 12 })]).line.remaining(), 188)
  assert.equal(await api([answer(200, { type: "none" }), answer(200, { totalUsage: 12 })]).line.remaining(), Infinity)
  await assert.rejects(api([answer(401), answer(401)]).line.remaining(), (error) => error instanceof LineError && error.status === 401)
})

test("a person LINE does not know is not a friend", async () => {
  assert.equal(await api([answer(404)]).line.isFriend("U1"), false)
  assert.equal(await api([answer(200)]).line.isFriend("U1"), true)
  await assert.rejects(api([answer(500)]).line.isFriend("U1"), LineError)
})

test("a push without a clear answer is asked again with the same key, so it arrives once", async () => {
  for (const first of [new Error("timeout"), answer(503)]) {
    const { line, calls } = api([first, answer(409, {}, { "x-line-accepted-request-id": "first" })])
    assert.equal(await line.push("U1", []), "first")
    assert.equal(calls.length, 2)
    assert.match(keyOf(calls[0]), /^[0-9a-f-]{36}$/)
    assert.equal(keyOf(calls[0]), keyOf(calls[1]))
    assert.equal(calls[0].url, "https://api.line.me/v2/bot/message/push")
  }
  const { line, calls } = api([answer(400)])
  await assert.rejects(line.push("U1", []), (error) => error instanceof LineError && error.status === 400)
  assert.equal(calls.length, 1)
  assert.equal(await api([answer(200, {}, { "x-line-request-id": "ok" })]).line.push("U1", []), "ok")
})
