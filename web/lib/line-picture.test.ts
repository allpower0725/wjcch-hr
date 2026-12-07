import assert from "node:assert/strict"
import test from "node:test"

import { linePicture } from "./line-picture"

test("a LINE profile picture URL is kept as given", () => {
  const url = "https://profile.line-scdn.net/0hSynthetic_Picture-1.A~b/x"
  assert.equal(linePicture(url), url)
})

test("a LINE account without a picture clears the stored one", () => {
  assert.equal(linePicture(undefined), null)
  assert.equal(linePicture(null), null)
})

test("anything else is ignored, keeping the stored picture", () => {
  for (const claim of [
    "", 7, {}, "https://example.com/0hPicture", "http://profile.line-scdn.net/0hPicture",
    "https://profile.line-scdn.net.example.com/0hPicture", "https://profile.line-scdn.net:8443/0hPicture",
    "https://user@profile.line-scdn.net/0hPicture", "https://profile.line-scdn.net/0hPicture?size=large",
    "https://profile.line-scdn.net/0hPicture#large", "https://profile.line-scdn.net/a/../0hPicture",
    "https://profile.line-scdn.net/a%2F..", "https://profile.line-scdn.net/", "https://PROFILE.line-scdn.net/0hPicture",
    `https://profile.line-scdn.net/${"a".repeat(501)}`,
  ]) {
    assert.equal(linePicture(claim), undefined, String(claim))
  }
})
