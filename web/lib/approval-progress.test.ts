import assert from "node:assert/strict"
import test from "node:test"
import {
  isProgressCard, isProgressUpdate, keepProgress, progressReasonLabel, progressStatus, progressTitle, type ProgressUpdate,
} from "./approval-progress"

const base = { kind: "update", page: "leave", caseId: "1", path: "/leave?case=1", state: "approved", step: null, next: null, reason: null } as const
const update = (key: string, at: string, fields: object): ProgressUpdate => ({ ...base, key, at, ...fields }) as ProgressUpdate
const overtime = { startsAt: "2026-12-22T17:00:00+08:00", endsAt: "2026-12-22T19:00:00+08:00" }
const leave = { kind: "leave", type: "personal", byDay: false, days: null, minutes: 240, substitute: null,
  startsAt: "2026-12-25T08:00:00+08:00", endsAt: "2026-12-25T12:00:00+08:00" }

test("says how a request stands", () => {
  assert.deepEqual(progressStatus({ state: "progress", step: 2 }), { label: "第 2 關已核准", tone: "ok" })
  const label = (state: ProgressUpdate["state"]) => progressStatus({ state, step: null })
  assert.deepEqual(label("approved"), { label: "已核准", tone: "ok" })
  assert.deepEqual(label("returned"), { label: "已退回", tone: "issue" })
  assert.deepEqual(label("rejected"), { label: "已駁回", tone: "issue" })
  assert.deepEqual(label("confirmed"), { label: "對方已同意", tone: "ok" })
  assert.deepEqual(label("declined"), { label: "對方不同意", tone: "issue" })
  assert.deepEqual(label("sent"), { label: "主管已送出", tone: "notice" })
  assert.deepEqual(label("effective"), { label: "已生效", tone: "ok" })
  assert.deepEqual((["returned", "rejected", "declined"] as const).map(progressReasonLabel), ["退回原因", "駁回原因", "不同意的原因"])
})

test("names each kind of request", () => {
  const title = (of: string, details: object) => Object.values(progressTitle(update("k", "2026-12-23T10:00:00+08:00", { of, details })))
  assert.deepEqual(title("punch_correction", { date: "2026-12-22" }), ["12 月 22 日（二）補打卡", ""])
  assert.deepEqual(title("overtime_correction", { overtime }), ["12 月 22 日（二）加班補打卡", "17:00–19:00"])
  assert.deepEqual(title("overtime", overtime), ["12 月 22 日（二）17:00–19:00 加班", ""])
  assert.deepEqual(title("profile_change", { section: "contact" }), ["聯絡方式修改申請", ""])
  assert.deepEqual(title("roster_member", { month: "2027-01", unitId: 5 }), ["2027 年 1 月班表", ""])
  assert.deepEqual(title("roster_unit", { month: "2027-01", units: ["內科病房", "外科病房"] }), ["2027 年 1 月單位班表", "內科病房、外科病房"])
  const [named, period] = title("leave", leave)
  assert.match(named, /^事假 4 小時/)
  assert.match(period, /12 月 25 日/)
  assert.deepEqual(title("shift_swap", { kind: "swap", date: "2026-12-25", targetDate: "2026-12-26", target: "王小明" }),
    ["調班 12 月 25 日（五） ↔ 王小明 12 月 26 日（六）", ""])
})

test("keeps the updates while the page stays open, one a request", () => {
  const first = update("a1", "2026-12-23T10:00:00+08:00", { of: "leave", details: leave, state: "progress", step: 1 })
  const other = update("b1", "2026-12-23T09:00:00+08:00", { of: "leave", details: leave, caseId: "2" })
  const kept = keepProgress([], [first, other])
  assert.deepEqual(kept.map((item) => item.key), ["a1", "b1"])
  // Opened again after they were counted as seen, the list is the same one.
  assert.equal(keepProgress(kept, []), kept)
  assert.equal(keepProgress(kept, [other]), kept)
  const done = update("a2", "2026-12-23T11:00:00.123456+08:00", { of: "leave", details: leave })
  assert.deepEqual(keepProgress(kept, [done]).map((item) => item.key), ["a2", "b1"])
  const month = (key: string, value: string, unitId: number) =>
    update(key, "2026-12-23T12:00:00+08:00", { of: "roster_member", caseId: null, details: { month: value, unitId } })
  assert.deepEqual(keepProgress([month("s1", "2027-01", 5)], [month("s2", "2027-01", 5), month("s3", "2027-02", 5)]).map((item) => item.key),
    ["s2", "s3"])
})

test("tells updates and their cards apart from what waits", () => {
  assert.equal(isProgressUpdate({ kind: "update" }), true)
  assert.equal(isProgressUpdate({ kind: "confirm", caseId: "1" }), false)
  assert.equal(isProgressUpdate({ section: "contact" }), false)
  assert.equal(isProgressCard("approvals"), true)
  for (const card of ["calendar", "admin/email-log", "", null, 3]) assert.equal(isProgressCard(card), false)
})
