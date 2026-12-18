import assert from "node:assert/strict"
import test from "node:test"
import { approvalsAttention, attentionText, parseHomeAttention } from "./home-attention"

test("主管簽核 counts what its four tabs count", () => {
  assert.equal(approvalsAttention({
    roster: [{ month: "2027-01", count: 2 }, { month: "2027-02", count: 1 }], corrections: 3, leave: 0, profile: 4,
  }), 10)
  assert.equal(approvalsAttention({ roster: [], corrections: 0, leave: 0, profile: 0 }), 0)
})

test("adds nothing when a part is missing", () => {
  const parts = { roster: [{ month: "2027-01", count: 2 }], corrections: 1, leave: 1, profile: 1 }
  assert.equal(approvalsAttention({ ...parts, roster: null }), null)
  assert.equal(approvalsAttention({ ...parts, corrections: null }), null)
  assert.equal(approvalsAttention({ ...parts, leave: null }), null)
  assert.equal(approvalsAttention({ ...parts, profile: null }), null)
})

test("parses only known non-negative counts", () => {
  assert.deepEqual(parseHomeAttention({ approvals: 5, other: 2 }), { approvals: 5 })
  assert.deepEqual(parseHomeAttention({ approvals: 0 }), { approvals: 0 })
  for (const approvals of [-1, 1.5, "3", null, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(parseHomeAttention({ approvals }), {})
  }
  for (const value of [null, undefined, "approvals", 3, [5]]) assert.deepEqual(parseHomeAttention(value), {})
})

test("names the count for screen readers", () => {
  assert.equal(attentionText(12), "，待處理 12 件")
})
