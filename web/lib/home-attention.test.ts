import assert from "node:assert/strict"
import test from "node:test"
import { approvalsAttention, attentionText, mergeAttention, parseHomeAttention, pickSwitched } from "./home-attention"

test("主管簽核 counts what its five tabs count", () => {
  assert.equal(approvalsAttention({
    roster: [{ month: "2027-01", count: 2 }, { month: "2027-02", count: 1 }], corrections: 3, leave: 0, overtime: 5, profile: 4,
  }), 15)
  assert.equal(approvalsAttention({ roster: [], corrections: 0, leave: 0, overtime: 0, profile: 0 }), 0)
})

test("adds nothing when a part is missing", () => {
  const parts = { roster: [{ month: "2027-01", count: 2 }], corrections: 1, leave: 1, overtime: 1, profile: 1 }
  assert.equal(approvalsAttention({ ...parts, roster: null }), null)
  assert.equal(approvalsAttention({ ...parts, corrections: null }), null)
  assert.equal(approvalsAttention({ ...parts, leave: null }), null)
  assert.equal(approvalsAttention({ ...parts, overtime: null }), null)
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

test("parses every card that can carry a label", () => {
  const all = {
    approvals: 1, profile: 2, corrections: 3, leave: 4, roster: 5, calendar: 6, "admin/punch-roster": 7,
    "admin/email-log": 8, overtime: 9,
  }
  assert.deepEqual(parseHomeAttention({ ...all, attendance: 9, "org-chart": 1, status: 401, error: "請重新登入。" }), all)
  assert.deepEqual(parseHomeAttention({ status: 401, error: "請重新登入。" }), {})
})

test("an identity switch answers only for its own cards", () => {
  assert.deepEqual(pickSwitched({ corrections: 2, leave: 0, overtime: 3, roster: 1, approvals: 2, profile: 4, calendar: 3 }),
    { corrections: 2, leave: 0, overtime: 3, roster: 1, approvals: 2 })
  assert.deepEqual(pickSwitched({}), {})
})

test("adds the progress of the unit rosters sent to what 主管簽核 shows", () => {
  const own = { profile: 1, calendar: 2, leave: 1, approvals: 1 }
  assert.deepEqual(mergeAttention(own, {}, 4), { profile: 1, calendar: 2, leave: 1, approvals: 5 })
  // Switched, the person's count takes the place of the administrator's.
  assert.deepEqual(mergeAttention({ profile: 1 }, { leave: 3, approvals: 2 }, 0), { profile: 1, leave: 3, approvals: 2 })
  // Without the tabs' count there is none: the card is closed to the viewer or part of it could not be read.
  assert.deepEqual(mergeAttention(own, {}, null), { profile: 1, calendar: 2, leave: 1 })
  assert.deepEqual(mergeAttention({}, {}, 3), { approvals: 3 })
})

test("names the count for screen readers", () => {
  assert.equal(attentionText(12), "，待處理 12 件")
  assert.equal(attentionText(3, "admin/email-log"), "，待處理 3 件")
  for (const slug of ["corrections", "leave", "overtime", "roster", "profile", "approvals"] as const) {
    assert.equal(attentionText(3, slug), "，有 3 件待處理或更新")
  }
  assert.equal(attentionText(2, "calendar"), "，有 2 項更新")
})
