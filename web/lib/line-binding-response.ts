import "server-only"

import { NextRequest, NextResponse } from "next/server"
import { bindingErrorBody } from "./line-binding-errors"
import { endLineTest, lineCookieNames, lineWebTokenHash, newLineWebToken, openLineTest, recordLinePicture,
  type LineTestMode } from "./line-test-db"
import { safeReturnPath } from "./prototype-auth"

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
 * picture: the verified ID token's profile picture URL, null when the LINE account has none, or undefined to leave
 * the stored one unchanged. Recording it never decides the sign-in.
 */
export async function beginVerifiedLineBinding(request: NextRequest, mode: LineTestMode, subject: string, returnTo: unknown,
  picture?: string | null) {
  const token = newLineWebToken()
  const report = await openLineTest(mode, subject, token.hash)
  if (!report?.deadline || (report.outcome !== "authenticated" && report.outcome !== "binding_required")) {
    return bindingError(report?.outcome)
  }
  if (picture !== undefined) await recordLinePicture(mode, token.hash, picture).catch(() => undefined)

  const names = lineCookieNames(mode)
  const pendingHash = lineWebTokenHash(request.cookies.get(names.binding)?.value)
  const loginHash = lineWebTokenHash(request.cookies.get(names.session)?.value)
  await endLineTest(mode, pendingHash)
  await endLineTest(mode, loginHash)
  const cookieOptions = lineCookieOptions(request, mode)
  if (report.outcome === "authenticated") {
    const response = lineResult({ destination: safeReturnPath(returnTo) })
    response.cookies.set(names.binding, "", { ...cookieOptions, maxAge: 0 })
    response.cookies.set(names.session, token.value, { ...cookieOptions, expires: report.deadline })
    return response
  }

  const response = lineResult({ needsBinding: true, remainingAttempts: report.attempts_remaining })
  response.cookies.set(names.session, "", { ...cookieOptions, maxAge: 0 })
  response.cookies.set(names.binding, token.value, { ...cookieOptions, expires: report.deadline })
  return response
}
