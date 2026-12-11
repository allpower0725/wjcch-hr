import assert from "node:assert/strict"
import test from "node:test"
import { correctionFeature, featureForPath, features, identitySwitchFeature, leaveFeature, rosterApprovalFeature } from "./features"

test("the approvals feature answers its new and old paths", () => {
  assert.equal(featureForPath("/approvals"), rosterApprovalFeature)
  assert.equal(featureForPath("/roster/approvals"), rosterApprovalFeature)
  assert.deepEqual([rosterApprovalFeature.slug, rosterApprovalFeature.title, rosterApprovalFeature.description],
    ["approvals", "主管簽核", "簽核班表與補打卡、查看知會"])
  assert.equal(identitySwitchFeature.description, "以員工或主管身分驗收班表與主管簽核")
})

test("補打卡 is a personal service at /corrections", () => {
  assert.equal(featureForPath("/corrections"), correctionFeature)
  assert.deepEqual([correctionFeature.title, correctionFeature.icon, correctionFeature.group], ["補打卡", "fingerprint", "personal"])
})

test("請假/調班 is a personal service at /leave", () => {
  assert.equal(featureForPath("/leave"), leaveFeature)
  assert.deepEqual([leaveFeature.title, leaveFeature.icon, leaveFeature.group], ["請假/調班", "calendarMinus", "personal"])
  assert.equal(features.findIndex((feature) => feature.slug === "leave"), features.findIndex((feature) => feature.slug === "corrections") + 1)
})
