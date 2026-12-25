import { NextRequest, NextResponse } from "next/server"
import type { IdentitySwitch } from "../../../../lib/admin-identity"
import { lineCookieOptions } from "../../../../lib/line-binding-response"
import { lineTestMode, newLineWebToken } from "../../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchCookie, rosterSwitchRequest } from "../../../../lib/roster-db"
import { cookieLife } from "../../../../lib/sign-in-device"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源切換身分。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "驗收身分資料格式有誤。" }, { status: 415 })
  }
  const input: unknown = await request.json().catch(() => null)
  if (!input || typeof input !== "object" || !("action" in input)) return NextResponse.json({}, { status: 400 })
  const cookie = rosterSwitchCookie(mode)
  const options = lineCookieOptions(request, mode)
  const headers = { "Cache-Control": "no-store" }
  try {
    if (input.action === "stop") {
      const result = await rosterSwitchRequest<{ ended: boolean }>(mode, { action: "stop" }, undefined, true)
      if ("error" in result && result.status !== 401) return NextResponse.json({ error: result.error }, { status: result.status, headers })
      const response = NextResponse.json({ ended: true }, { headers })
      response.cookies.set(cookie, "", { ...options, maxAge: 0 })
      return response
    }
    const employeeId = "employeeId" in input ? input.employeeId : undefined
    if (input.action !== "start" || typeof employeeId !== "number" || !Number.isInteger(employeeId) || employeeId < 1 || employeeId > 2147483647) {
      return NextResponse.json({ error: "請選擇驗收對象。" }, { status: 400, headers })
    }
    const token = newLineWebToken()
    const result = await rosterSwitchRequest<IdentitySwitch>(mode, { action: "start", employeeId }, token.hash, true)
    if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status, headers })
    const response = NextResponse.json({ started: true }, { headers })
    response.cookies.set(cookie, token.value, { ...options, ...cookieLife(request.headers, { expires: new Date(result.expiresAt) }) })
    return response
  } catch {
    return NextResponse.json({ error: "暫時無法切換驗收身分。" }, { status: 503, headers })
  }
}
