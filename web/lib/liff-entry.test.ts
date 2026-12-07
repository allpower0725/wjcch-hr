import assert from "node:assert/strict"
import test from "node:test"

import { isLiffAutoLogin, liffEntryPath, withoutLiffAutoLogin } from "./liff-entry"

test("liffEntryPath encodes the return path and marks only the entry link for automatic login", () => {
  assert.equal(liffEntryPath("/"), "/liff?returnTo=%2F")
  assert.equal(liffEntryPath("/", true), "/liff?returnTo=%2F&start=line")
  assert.equal(liffEntryPath("/roster", true), "/liff?returnTo=%2Froster&start=line")
})

test("isLiffAutoLogin accepts only the entry marker", () => {
  assert.equal(isLiffAutoLogin("line"), true)
  assert.equal(isLiffAutoLogin(undefined), false)
  assert.equal(isLiffAutoLogin("1"), false)
  assert.equal(isLiffAutoLogin(["line"]), false)
})

test("withoutLiffAutoLogin drops the marker and keeps the rest of the address", () => {
  const origin = "https://hr.example.test"
  assert.equal(withoutLiffAutoLogin(`${origin}/liff?returnTo=%2F&start=line`), `${origin}/liff?returnTo=%2F`)
  assert.equal(withoutLiffAutoLogin(`${origin}/liff?start=line&returnTo=%2Froster&demo=leave`),
    `${origin}/liff?returnTo=%2Froster&demo=leave`)
  assert.equal(withoutLiffAutoLogin(`${origin}/liff?returnTo=%2F`), `${origin}/liff?returnTo=%2F`)
  assert.equal(withoutLiffAutoLogin(`${origin}/liff?start=line`), `${origin}/liff`)
})
