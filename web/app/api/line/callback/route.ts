import { NextRequest, NextResponse } from "next/server"
import { lineCookieOptions, lineWebCookie, lineWebReturn, lineWebSettings, openVerifiedLine } from "../../../../lib/line-binding-response"
import { isLineUserId, verifyLineIdToken } from "../../../../lib/line-id-token"
import { linePicture } from "../../../../lib/line-picture"
import { lineTestMode, type LineTestMode } from "../../../../lib/line-test-db"
import { readLineWebLogin, reusedLineSignIn, sameLineState } from "../../../../lib/line-web-login"
import { safeReturnPath } from "../../../../lib/prototype-auth"

async function exchangeCode(settings: NonNullable<ReturnType<typeof lineWebSettings>>, code: string, verifier: string) {
  const response = await fetch("https://api.line.me/oauth2/v2.1/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: settings.redirectUri,
      client_id: settings.channelId, client_secret: settings.channelSecret, code_verifier: verifier,
    }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(6000),
  })
  if (!response.ok) {
    // LINE's error code names a wrong setting (invalid_client) without holding anything of the person.
    const report = await response.json().catch(() => null)
    console.error("LINE token request failed", response.status, String(report?.error ?? "").slice(0, 60))
    return
  }
  const { id_token: idToken } = await response.json()
  return typeof idToken === "string" ? idToken : undefined
}

async function signIn(request: NextRequest, mode: LineTestMode) {
  const { searchParams } = request.nextUrl
  const login = readLineWebLogin(request.cookies.get(lineWebCookie)?.value)
  const returnTo = safeReturnPath(login?.returnTo)
  if (!login || !sameLineState(login, searchParams.get("state"))) return lineWebReturn(request, returnTo, { problem: "expired" })
  const settings = lineWebSettings(request)
  if (!settings) return lineWebReturn(request, returnTo, { problem: "not-configured" })
  const code = searchParams.get("code")
  if (!code) return lineWebReturn(request, returnTo, { problem: "cancelled" })

  try {
    const idToken = await exchangeCode(settings, code, login.verifier)
    const claims = idToken ? await verifyLineIdToken(idToken, settings.channelId) : 502
    if (typeof claims === "number" || claims.nonce !== login.nonce || !isLineUserId(claims.sub)) {
      return lineWebReturn(request, returnTo, { problem: "unavailable" })
    }
    if (reusedLineSignIn(claims.amr)) return lineWebReturn(request, returnTo, { problem: "reused" })

    const opened = await openVerifiedLine(request, mode, claims.sub, linePicture(claims.picture))
    if (!opened.setCookies) return lineWebReturn(request, returnTo, { problem: opened.problem ?? "unavailable" })
    return opened.setCookies(opened.signedIn ? lineWebReturn(request, returnTo)
      : lineWebReturn(request, returnTo, { attempts: String(opened.attempts) }))
  } catch {
    // The request holds a one-time code, so keep details out of logs and addresses.
    return lineWebReturn(request, returnTo, { problem: "unavailable" })
  }
}

/** Where LINE sends the browser back: checks who LINE verified, then signs them in or starts their first binding. */
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!mode || mode === "local") return new NextResponse(null, { status: 404 })
  const response = await signIn(request, mode)
  response.cookies.set(lineWebCookie, "", { ...lineCookieOptions(request, mode), maxAge: 0 })
  return response
}
