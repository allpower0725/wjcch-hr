import assert from "node:assert/strict"
import test from "node:test"

import {
  rosterCaseUnits, rosterInboxHref, rosterMonthLabel, rosterWaitingTotal, type InboxCase, type InboxUnit, type WaitingMonth,
} from "./roster-approval"

const waiting: WaitingMonth[] = [
  { month: "2026-12", count: 1 },
  { month: "2027-01", count: 2 },
  { month: "2027-02", count: 1 },
]

const unit: InboxUnit = {
  kind: "unit", unitId: 15, unit: "資訊組", month: "2027-01", batchSize: 3, received: 3, total: 5,
  since: "2026-12-16T06:20:00Z", late: false,
}
const card = { caseId: "9", unit: "資訊組", sourceUnits: ["資訊組"] } as InboxCase

test("counts the roster work waiting in every month", () => {
  assert.equal(rosterWaitingTotal(waiting), 4)
  assert.equal(rosterWaitingTotal([]), 0)
})

test("names a roster month", () => {
  assert.equal(rosterMonthLabel("2027-01"), "2027 年 1 月")
  assert.equal(rosterMonthLabel("2026-12"), "2026 年 12 月")
})

test("opens units and cases at the addresses 通知信 links use", () => {
  assert.equal(rosterInboxHref(unit), "/approvals?month=2027-01&unit=15")
  assert.equal(rosterInboxHref({ ...card, kind: "case" }), "/approvals?case=9")
  assert.equal(rosterInboxHref(card), "/approvals?case=9")
})

test("names a case by the units it carries", () => {
  assert.equal(rosterCaseUnits(card), "資訊組")
  assert.equal(rosterCaseUnits({ unit: "內外科", sourceUnits: ["病房組", "外科組"] }), "病房組、外科組")
  assert.equal(rosterCaseUnits({ unit: "資訊組", sourceUnits: [] }), "資訊組")
})
