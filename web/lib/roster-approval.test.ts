import assert from "node:assert/strict"
import test from "node:test"

import { otherWaitingMonths, reviewDefaultMonth, rosterWaitingTotal, type WaitingMonth } from "./roster-approval"

const waiting: WaitingMonth[] = [
  { month: "2026-12", count: 1 },
  { month: "2027-01", count: 2 },
  { month: "2027-02", count: 1 },
]

test("counts the roster work waiting in every month", () => {
  assert.equal(rosterWaitingTotal(waiting), 4)
  assert.equal(rosterWaitingTotal([]), 0)
})

test("opens on the earliest month with work waiting, or else next month", () => {
  assert.equal(reviewDefaultMonth(waiting, "2027-01"), "2026-12")
  assert.equal(reviewDefaultMonth([{ month: "2027-03", count: 1 }], "2027-01"), "2027-03")
  assert.equal(reviewDefaultMonth([], "2027-01"), "2027-01")
})

test("lists the other months with work waiting under their names", () => {
  assert.deepEqual(otherWaitingMonths(waiting, "2027-01"), [
    { month: "2026-12", count: 1, label: "2026 年 12 月", name: "2026 年 12 月，待處理 1 件" },
    { month: "2027-02", count: 1, label: "2027 年 2 月", name: "2027 年 2 月，待處理 1 件" },
  ])
  assert.deepEqual(otherWaitingMonths([{ month: "2027-01", count: 2 }], "2027-01"), [])
})
