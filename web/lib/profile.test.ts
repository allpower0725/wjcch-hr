import assert from "node:assert/strict"
import test from "node:test"

import { featureForPath, profileFeature } from "./features"
import { addressText, highestEducation, licenseBreakdown, tenure, tenureParts } from "./profile"

test("我的資料 is the personal service at /profile", () => {
  assert.equal(featureForPath("/profile"), profileFeature)
  assert.deepEqual([profileFeature.title, profileFeature.icon, profileFeature.group], ["我的資料", "user", "personal"])
})

test("tenure counts whole years and months up to today in Taipei", () => {
  assert.deepEqual(tenure("2018-03-01", "2026-12-10"), { years: 8, months: 9 })
  assert.deepEqual(tenure("2018-12-11", "2026-12-10"), { years: 7, months: 11 })
  assert.deepEqual(tenure("2018-12-10", "2026-12-10"), { years: 8, months: 0 })
  assert.deepEqual(tenure("2026-11-10", "2026-12-10"), { years: 0, months: 1 })
  assert.deepEqual(tenure("2026-11-15", "2026-12-10"), { years: 0, months: 0 })
  assert.deepEqual(tenure("2026-12-10", "2026-12-10"), { years: 0, months: 0 })
  // A month is whole only once its day comes round, so the last day of a long month waits for the next one.
  assert.deepEqual(tenure("2026-01-31", "2026-02-28"), { years: 0, months: 0 })
})

test("tenure is unknown without a hire date or before it", () => {
  assert.equal(tenure(null, "2026-12-10"), undefined)
  assert.equal(tenure("2027-01-01", "2026-12-10"), undefined)
})

test("tenure parts leave out a zero side, and nothing under a month", () => {
  assert.deepEqual(tenureParts({ years: 8, months: 9 }), [[8, "年"], [9, "個月"]])
  assert.deepEqual(tenureParts({ years: 8, months: 0 }), [[8, "年"]])
  assert.deepEqual(tenureParts({ years: 0, months: 5 }), [[5, "個月"]])
  assert.deepEqual(tenureParts({ years: 0, months: 0 }), [])
})

test("the highest education is the one marked, never a guess", () => {
  const high = { id: 2, school: "合成大學", major: "合成學系", highest: true }
  const school = { id: 1, school: "合成高中", major: null, highest: false }
  assert.equal(highestEducation([high, school]), high)
  assert.equal(highestEducation([school]), undefined)
  assert.equal(highestEducation([]), undefined)
})

test("the license breakdown counts each status that occurs, valid first", () => {
  const license = (status: "valid" | "expired" | "not_yet_valid" | "validity_unknown") => ({ status })
  assert.equal(licenseBreakdown([license("expired"), license("valid"), license("valid"), license("validity_unknown")]),
    "有效 2・已過期 1・效期未登錄 1")
  assert.equal(licenseBreakdown([license("not_yet_valid")]), "尚未生效 1")
  assert.equal(licenseBreakdown([]), undefined)
})

test("the address joins its filled parts", () => {
  assert.equal(addressText({ addressCity: "臺北市", addressDistrict: "中正區", addressDetail: "合成路 1 號" }),
    "臺北市中正區合成路 1 號")
  assert.equal(addressText({ addressCity: "臺北市", addressDistrict: null, addressDetail: null }), "臺北市")
  assert.equal(addressText({ addressCity: null, addressDistrict: null, addressDetail: null }), undefined)
})
