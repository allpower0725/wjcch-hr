import assert from "node:assert/strict"
import test from "node:test"

import type { EmailItem } from "./email-notifications"
import { composeLineMessage } from "./line-message"
import { lineSamples } from "./line-samples"

const site = { origin: "https://hr.example.test", liffId: "123-abc" }
const samples = lineSamples()
const sample = (name: string, extra: Partial<EmailItem> = {}) => ({ ...samples.find((item) => item.key === `sample:${name}`)!, ...extra })
type Any = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const nodes = (node: Any): Any[] => [node, ...["header", "body", "footer"].flatMap((part) => node[part] ? nodes(node[part]) : []),
  ...(node.contents ?? []).flatMap(nodes)]
const texts = (node: Any) => nodes(node).filter(({ type }) => type === "text").map(({ text }) => text)
const button = (node: Any) => nodes(node).find(({ type }) => type === "button")!
const card = (name: string, extra?: Partial<EmailItem>) => composeLineMessage([sample(name, extra)], site)

test("a request to approve says what it is, whose, and its facts, and opens the one case", () => {
  const message = card("leave", { path: "/approvals?type=leave&case=1" })
  assert.equal(message.type, "flex")
  assert.equal(message.altText, "請假申請待您簽核：王小明")
  assert.equal(message.contents.type, "bubble")
  assert.deepEqual(texts(message.contents), ["人資工作台", "待您簽核", "請假申請", "王小明（護理部）", "假別", "事假",
    "時間", "12/30（三）08:00–12:00", "時數", "4 小時", "代班人", "李小華"])
  const { action } = button(message.contents)
  assert.equal(action.label, "開啟這件")
  const uri = new URL(action.uri)
  assert.equal(uri.origin + uri.pathname, "https://liff.line.me/123-abc")
  assert.equal(uri.searchParams.get("returnTo"), "/approvals?type=leave&case=1")
  assert.equal(action.altUri.desktop, "https://hr.example.test/approvals?type=leave&case=1")
})

test("the notification on a locked phone never names the kind of leave", () => {
  for (const item of samples) assert.doesNotMatch(composeLineMessage([item], site).altText, /事假|產假|病假/)
})

test("a colleague is asked with the shift only", () => {
  assert.deepEqual(texts(card("leave_confirm").contents), ["人資工作台", "待您確認", "請您代班", "王小明（護理部）", "班次", "12/30（三）白班\n08:00–17:00"])
  assert.deepEqual(texts(card("swap_confirm").contents).slice(2), ["請您調班", "王小明（護理部）", "王小明", "12/30（三）", "李小華", "1/2（六）"])
  const alone = texts(card("shift_swap", { details: { date: "2026-12-30", targetDate: "2027-01-02", target: null } }).contents)
  assert.deepEqual(alone.slice(4), ["原上班日", "12/30（三）", "改到", "1/2（六）"])
})

test("news of a request shows its state, and a returned one leads to the reason without telling it", () => {
  const approved = card("leave:approved")
  assert.equal(approved.altText, "您的請假申請已核准")
  assert.deepEqual(texts(approved.contents).slice(1, 3), ["已核准", "請假申請"])
  assert.equal(button(approved.contents).action.label, "開啟這件")
  const returned = card("shift_swap:returned", { details: { ...sample("shift_swap:returned").details, reason: "人力不足" } })
  assert.equal(texts(returned.contents)[1], "已退回")
  assert.equal(button(returned.contents).action.label, "查看原因")
  assert.ok(!JSON.stringify(returned).includes("人力不足") && !JSON.stringify(returned).includes("原因請開啟"))
  assert.notEqual(button(returned.contents).color, button(approved.contents).color)
})

test("a unit's rosters share one card, and what waits comes before the news", () => {
  const message = composeLineMessage([sample("leave:approved"), sample("send:王小明"), sample("leave_confirm"), sample("send:李小華"), sample("leave")], site)
  assert.equal(message.contents.type, "carousel")
  const bubbles = message.contents.contents as Any[]
  assert.deepEqual(bubbles.map((bubble) => texts(bubble)[1]), ["待您簽核", "待您確認", "待您送出", "已核准"])
  assert.ok(texts(bubbles[2]).includes("王小明、李小華"))
  assert.equal(message.altText, "有 3 件事項待您處理、1 件申請有新進度")
})

test("a message keeps to LINE's twelve cards and says how many more there are", () => {
  const many = (count: number) => composeLineMessage(Array.from({ length: count }, (_, at) => sample("leave_cancel", { key: `case:${at}:1` })), site)
  assert.equal((many(12).contents.contents as Any[]).length, 12)
  const bubbles = many(15).contents.contents as Any[]
  assert.equal(bubbles.length, 12)
  assert.deepEqual(texts(bubbles[11]).slice(2), ["還有 4 件"])
  assert.equal(button(bubbles[11]).action.altUri.desktop, "https://hr.example.test/")
})

test("every kind stays inside LINE's limits with nothing empty", () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  for (const item of samples) {
    const { contents, altText } = composeLineMessage([item], site)
    assert.ok(bytes(contents) < 30_000 && altText.length > 0 && altText.length <= 1500)
    assert.ok(texts(contents).every((value) => typeof value === "string" && value && !/undefined|null|NaN/.test(value)), texts(contents).join())
    assert.ok(button(contents).action.uri.length <= 1000 && button(contents).action.label.length <= 20)
  }
  const largest = composeLineMessage(Array.from({ length: 30 }, (_, at) => sample("leave_cancel", { key: `case:${at}:1`,
    applicant: "測試姓名".repeat(5), path: "/approvals?month=2027-01&case=123456789&from=inbox" })), site)
  assert.ok(bytes(largest.contents) < 50_000, String(bytes(largest.contents)))
})
