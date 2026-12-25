import { NextRequest, NextResponse } from "next/server"
import { lineCookieOptions, lineWebCookie, lineWebReturn, lineWebSettings } from "../../../../lib/line-binding-response"
import { lineTestMode } from "../../../../lib/line-test-db"
import { lineAuthorizeUrl, lineWebLoginMinutes, newLineWebLogin, writeLineWebLogin } from "../../../../lib/line-web-login"
import { safeReturnPath } from "../../../../lib/prototype-auth"

/** Sends a shared computer to LINE for a full verification; LINE answers at /api/line/callback. */
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!mode || mode === "local") return new NextResponse(null, { status: 404 })
  const returnTo = safeReturnPath(request.nextUrl.searchParams.get("returnTo"))
  const settings = lineWebSettings(request)
  if (!settings) return lineWebReturn(request, returnTo, { problem: "not-configured" })

  const login = newLineWebLogin(returnTo)
  const response = NextResponse.redirect(lineAuthorizeUrl(login, settings.channelId, settings.redirectUri), 303)
  response.headers.set("Cache-Control", "no-store")
  // Lax: the cookie has to come along when LINE sends the browser back.
  response.cookies.set(lineWebCookie, writeLineWebLogin(login), { ...lineCookieOptions(request, mode), maxAge: lineWebLoginMinutes * 60 })
  return response
}
