import assert from "node:assert/strict"
import test from "node:test"

import { bindingErrorBody, unregisteredDataHint } from "./line-binding-errors"

test("a record without a birth date names the missing item and where to report it", () => {
  const { body, status } = bindingErrorBody("birth_date_missing", 3)
  assert.equal(status, 422)
  assert.equal(body.incomplete, true)
  assert.equal(body.remainingAttempts, 3)
  assert.match(body.error, /缺少您的出生日期/)
  assert.match(body.detail ?? "", /資訊單位補登出生日期/)
  assert.equal(body.restart, undefined)
})

test("an ordinary mismatch and the lockout point to unregistered data without naming either field", () => {
  const mismatch = bindingErrorBody("mismatch", 4)
  assert.equal(mismatch.status, 422)
  assert.equal(mismatch.body.incomplete, undefined)
  assert.equal(mismatch.body.remainingAttempts, 4)
  assert.equal(mismatch.body.detail, unregisteredDataHint)
  assert.match(unregisteredDataHint, /身分證字號（或居留證號）或出生日期/)
  assert.match(unregisteredDataHint, /資訊單位/)

  const locked = bindingErrorBody("locked")
  assert.equal(locked.status, 423)
  assert.deepEqual([locked.body.remainingAttempts, locked.body.restart, locked.body.detail], [0, true, unregisteredDataHint])
})

test("other outcomes keep their earlier responses", () => {
  assert.deepEqual(bindingErrorBody("expired"), { status: 410, body: { error: "這次綁定驗證已逾時，請重新確認 LINE 身分。", restart: true } })
  assert.equal(bindingErrorBody("ineligible").status, 403)
  assert.equal(bindingErrorBody(undefined).status, 503)
})
