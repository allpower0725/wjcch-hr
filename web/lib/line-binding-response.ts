import "server-only"

import { NextRequest, NextResponse } from "next/server"
import { bindingFailureLimit } from "./binding-policy"
import { bindingErrorBody } from "./line-binding-errors"
import { endLineTest, lineCookieNames, lineWebTokenHash, newLineWebToken, openLineTest, recordLinePicture,
  type LineTestMode } from "./line-test-db"
import { lineWebCallbackPath, type LineWebProblem } from "./line-web-login"
import { safeReturnPath } from "./prototype-auth"
import { isRosterMode, rosterSwitchCookie } from "./roster-db"
import { cookieLife } from "./sign-in-device"

export function lineResult(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } })
}

export function bindingError(outcome: string | undefined, remainingAttempts?: number | null) {
  const { body, status } = bindingErrorBody(outcome, remainingAttempts)
  return lineResult(body, status)
}

export function lineCookieOptions(request: NextRequest, mode: LineTestMode) {
  return { httpOnly: true, sameSite: "lax" as const, secure: mode !== "local" || request.nextUrl.protocol === "https:", path: "/" }
}

/**
 * Signs in the LINE account that LINE verified, or starts its first binding. setCookies puts the result on the response.
 * picture: the verified ID token's profile picture URL, null when the LINE account has none, or undefined to leave
 * the stored one unchanged. Recording it never decides the sign-in.
 */
export async function openVerifiedLine(request: NextRequest, mode: LineTestMode, subject: string, picture?: string | null) {
  const token = newLineWebToken()
  const report = await openLineTest(mode, subject, token.hash)
  const { deadline, outcome } = report ?? {}
  if (!deadline || (outcome !== "authenticated" && outcome !== "binding_required")) return { problem: outcome }
  if (picture !== undefined) await recordLinePicture(mode, token.hash, picture).catch(() => undefined)

  const names = lineCookieNames(mode)
  await endLineTest(mode, lineWebTokenHash(request.cookies.get(names.binding)?.value))
  await endLineTest(mode, lineWebTokenHash(request.cookies.get(names.session)?.value))
  const signedIn = outcome === "authenticated"
  return {
    signedIn,
    attempts: report?.attempts_remaining ?? bindingFailureLimit,
    setCookies(response: NextResponse) {
      const options = lineCookieOptions(request, mode)
      const [current, other] = signedIn ? [names.session, names.binding] : [names.binding, names.session]
      response.cookies.set(other, "", { ...options, maxAge: 0 })
      response.cookies.set(current, token.value, { ...options, ...cookieLife(request.headers, { expires: deadline }) })
      dropIdentitySwitch(request, response, mode)
      return response
    },
  }
}

/** 身分切換 belongs to the sign-in it was started in; one left by an idle sign-in must not follow the next person. */
export function dropIdentitySwitch(request: NextRequest, response: NextResponse, mode: LineTestMode) {
  if (isRosterMode(mode) && request.cookies.has(rosterSwitchCookie(mode))) {
    response.cookies.set(rosterSwitchCookie(mode), "", { ...lineCookieOptions(request, mode), maxAge: 0 })
  }
}

export async function beginVerifiedLineBinding(request: NextRequest, mode: LineTestMode, subject: string, returnTo: unknown,
  picture?: string | null) {
  const opened = await openVerifiedLine(request, mode, subject, picture)
  if (!opened.setCookies) return bindingError(opened.problem)
  return opened.setCookies(lineResult(opened.signedIn ? { destination: safeReturnPath(returnTo) }
    : { needsBinding: true, remainingAttempts: opened.attempts }))
}

export const lineWebCookie = "__Host-hr_line_web_login"

/** What a computer's LINE sign-in needs; the address LINE returns to has to be registered in the LINE channel. */
export function lineWebSettings(request: NextRequest) {
  const channelId = process.env.LINE_LOGIN_CHANNEL_ID?.trim()
  const channelSecret = process.env.LINE_LOGIN_CHANNEL_SECRET?.trim()
  if (!channelId || !channelSecret) return
  return { channelId, channelSecret, redirectUri: `https://${request.headers.get("host")}${lineWebCallbackPath}` }
}

/** Back to the page the person came for, or to the sign-in page with what is next there. */
export function lineWebReturn(request: NextRequest, returnTo: string, next?: { problem: LineWebProblem | (string & {}) } | { attempts: string }) {
  const path = next ? `/liff?${new URLSearchParams({ returnTo, ...next })}` : returnTo
  return NextResponse.redirect(`https://${request.headers.get("host")}${path}`, { status: 303, headers: { "Cache-Control": "no-store" } })
}
