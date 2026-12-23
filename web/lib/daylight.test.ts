import assert from "node:assert/strict"
import test from "node:test"
import { daylightAt, taipeiDaylight } from "./daylight"

test("each part of the day starts on its hour", () => {
  const hours = Array.from({ length: 24 }, (_, hour) => daylightAt(hour))
  assert.deepEqual(hours, [
    ...Array(5).fill("night"), ...Array(3).fill("dawn"), ...Array(8).fill("day"), ...Array(2).fill("dusk"), ...Array(6).fill("night"),
  ])
})

test("the light follows Taipei whatever zone the server runs in", () => {
  assert.equal(taipeiDaylight(new Date("2026-12-22T20:59:00Z")), "night")
  assert.equal(taipeiDaylight(new Date("2026-12-22T21:00:00Z")), "dawn")
  assert.equal(taipeiDaylight(new Date("2026-12-23T00:00:00Z")), "day")
  assert.equal(taipeiDaylight(new Date("2026-12-23T08:30:00Z")), "dusk")
  assert.equal(taipeiDaylight(new Date("2026-12-23T16:00:00Z")), "night")
})
