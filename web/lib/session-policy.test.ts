import assert from "node:assert/strict"
import test from "node:test"

import { backgroundHeader, countdown, isBackgroundRequest, nextEnd, parseSessionTimeLeft } from "./session-policy"

test("only a request marked by the page counts as background", () => {
  assert.equal(isBackgroundRequest(new Headers(backgroundHeader)), true)
  assert.equal(isBackgroundRequest(new Headers()), false)
})

test("the nearer limit ends the sign-in", () => {
  assert.deepEqual(nextEnd({ idle: 1800, session: 14400 }), { seconds: 1800, by: "idle" })
  assert.deepEqual(nextEnd({ idle: 1800, session: 240 }), { seconds: 240, by: "session" })
})

test("the countdown shows whole minutes and seconds and stops at zero", () => {
  assert.equal(countdown(300), "5:00")
  assert.equal(countdown(61.2), "1:02")
  assert.equal(countdown(-3), "0:00")
})

test("time left is read only when it is whole", () => {
  assert.deepEqual(parseSessionTimeLeft({ employeeNo: "A1", idle: 1, session: 2, more: 3 }), { employeeNo: "A1", idle: 1, session: 2 })
  assert.equal(parseSessionTimeLeft({ employeeNo: "A1", idle: null, session: 2 }), undefined)
  assert.equal(parseSessionTimeLeft(null), undefined)
})
