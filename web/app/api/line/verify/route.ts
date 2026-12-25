import { NextRequest, NextResponse } from "next/server"
import { beginVerifiedLineBinding, bindingError } from "../../../../lib/line-binding-response"
import { isLineUserId, verifyLineIdToken } from "../../../../lib/line-id-token"
import { linePicture } from "../../../../lib/line-picture"
import { lineTestMode } from "../../../../lib/line-test-db"
import { localLineTunnelOrigin } from "../../../../lib/prototype-host"

const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

function result(verified: boolean, status: number) {
  return NextResponse.json({ verified }, { status, headers: { "Cache-Control": "no-store" } })
}

export async function POST(request: NextRequest) {
  const host = request.headers.get("host")
  const mode = lineTestMode(request.headers)
  const verifiedMode = mode !== "local" ? mode : undefined
  if (localLineTunnelOrigin() && !verifiedMode) return result(false, 404)
  const protocol = verifiedMode ? "https:" : request.nextUrl.protocol
  if (!host || request.headers.get("origin") !== protocol + "//" + host) {
    return result(false, 403)
  }

  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return result(false, 415)
  }

  const channelId = process.env.LINE_LOGIN_CHANNEL_ID?.trim()
  if (!channelId) return result(false, 503)

  const body: unknown = await request.json().catch(() => null)
  const token = body && typeof body === "object" && "idToken" in body ? body.idToken : null
  if (typeof token !== "string" || token.length > 8192 || !tokenPattern.test(token)) {
    return result(false, 400)
  }

  const claims = await verifyLineIdToken(token, channelId)
  if (typeof claims === "number") return result(false, claims)
  if (!verifiedMode) return result(true, 200)
  if (!isLineUserId(claims.sub)) return result(false, 401)
  const returnTo = body && typeof body === "object" && "returnTo" in body ? body.returnTo : undefined
  try {
    return await beginVerifiedLineBinding(request, verifiedMode, claims.sub, returnTo, linePicture(claims.picture))
  } catch {
    return bindingError(undefined)
  }
}
