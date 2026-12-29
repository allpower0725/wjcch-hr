import assert from "node:assert/strict"
import test from "node:test"

import { liffEntry, safeReturnPath } from "./return-path"

test("signing in returns to the one case a link opened", () => {
  for (const path of ["/", "/roster", "/leave?case=5", "/approvals?type=leave&case=1", "/approvals?month=2027-01&case=9&from=inbox"]) {
    assert.equal(safeReturnPath(path), path)
  }
  assert.equal(safeReturnPath("/approvals?month=2027-01&unit=15#review-stage-title"), "/approvals?month=2027-01&unit=15")
})

test("nothing but this site's pages is a place to return to", () => {
  for (const path of [undefined, null, 5, "", "leave?case=5", "https://evil.example/leave", "//evil.example/leave", "/\\evil.example/leave",
    "/\t/evil.example/leave", "/leave/../api/session", "/unknown?case=5", "/api/line/login?returnTo=%2F", "/leave?" + "a".repeat(600)]) {
    assert.equal(safeReturnPath(path), "/", String(path))
  }
})

test("a LIFF link's page is read from liff.state until the SDK moves it to the address", () => {
  const expected = { returnTo: "/leave?case=5", start: "line" }
  const query = new URLSearchParams({ returnTo: "/leave?case=5", start: "line" })
  assert.deepEqual(liffEntry(Object.fromEntries(query)), expected)
  assert.deepEqual(liffEntry({ "liff.state": `?${query}` }), expected)
  assert.deepEqual(liffEntry({}), { returnTo: "/", start: undefined })
  assert.deepEqual(liffEntry({ "liff.state": "?returnTo=https%3A%2F%2Fevil.example%2Fleave" }), { returnTo: "/", start: undefined })
  assert.deepEqual(liffEntry({ "liff.state": ["?returnTo=%2Fleave"] }), { returnTo: "/", start: undefined })
})
