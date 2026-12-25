import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"

import { lineAuthorizeUrl, lineWebProblem, newLineWebLogin, readLineWebLogin, reusedLineSignIn, sameLineState, writeLineWebLogin } from "./line-web-login"
import { cookieLife, isSharedComputer } from "./sign-in-device"

const agent = (value?: string) => new Headers(value === undefined ? {} : { "user-agent": value })
const edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"
const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1"

test("a computer asks LINE for a full verification, by QR code first", () => {
  const login = newLineWebLogin("/roster")
  const url = new URL(lineAuthorizeUrl(login, "123", "https://hr.example.test/api/line/callback"))
  assert.equal(url.origin + url.pathname, "https://access.line.me/oauth2/v2.1/authorize")
  const params = Object.fromEntries(url.searchParams)
  assert.equal(params.prompt, "login")
  assert.equal(params.initial_amr_display, "lineqr")
  assert.equal(params.state, login.state)
  assert.equal(params.nonce, login.nonce)
  assert.equal(params.code_challenge, createHash("sha256").update(login.verifier).digest("base64url"))
  assert.ok(!url.href.includes(login.verifier))
})

test("the sign-in kept in the browser reads back whole or not at all", () => {
  const login = newLineWebLogin("/calendar?date=2026-12-25")
  const kept = writeLineWebLogin(login)
  assert.deepEqual(readLineWebLogin(kept), login)
  for (const broken of [undefined, "", "a.b.c.d", `${kept}.more`, kept.slice(1)]) assert.equal(readLineWebLogin(broken), undefined)
})

test("only the state LINE was given matches", () => {
  const login = newLineWebLogin("/")
  assert.equal(sameLineState(login, login.state), true)
  assert.equal(sameLineState(login, newLineWebLogin("/").state), false)
  assert.equal(sameLineState(login, null), false)
  assert.equal(sameLineState(login, "short"), false)
})

test("a sign-in LINE remembered is not a verification", () => {
  assert.equal(reusedLineSignIn(["linesso"]), true)
  assert.equal(reusedLineSignIn(["pwd", "lineautologin"]), true)
  assert.equal(reusedLineSignIn(["lineqr"]), false)
  assert.equal(reusedLineSignIn(["pwd", "mfa"]), false)
  assert.equal(reusedLineSignIn(undefined), false)
})

test("only known problems have a message", () => {
  assert.match(lineWebProblem("reused") ?? "", /重新驗證/)
  assert.equal(lineWebProblem("toString"), undefined)
  assert.equal(lineWebProblem(["reused"]), undefined)
})

test("computers and unknown browsers are shared; phones, tablets and LINE are not", () => {
  assert.equal(isSharedComputer(agent(edge)), true)
  assert.equal(isSharedComputer(agent()), true)
  assert.equal(isSharedComputer(agent(phone)), false)
  assert.equal(isSharedComputer(agent("Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36")), false)
  assert.equal(isSharedComputer(agent(`${edge} Line/9.10.0 LIFF`)), false)
})

test("a sign-in cookie ends with the browser on a computer and keeps its life on a phone", () => {
  const life = { maxAge: 60 }
  assert.deepEqual(cookieLife(agent(edge), life), {})
  assert.deepEqual(cookieLife(agent(phone), life), life)
})
