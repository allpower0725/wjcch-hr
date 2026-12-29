import { NextRequest, NextResponse } from "next/server"
import { rosterIdentityHeader } from "../../../lib/admin-identity"
import { notifyByLine } from "../../../lib/line-notify"
import { lineTestMode } from "../../../lib/line-test-db"
import { parseOvertimePost } from "../../../lib/overtime"
import { overtimeRequests } from "../../../lib/overtime-db"
import { isRosterMode, rosterSwitchWriteScope } from "../../../lib/roster-db"

/**
 * Sends or withdraws an overtime request, or works out what a time would come to; the database checks the rules, the
 * sign-in and any identity switch again.
 */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源處理加班申請。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "加班資料格式有誤。" }, { status: 415 })
  }
  const operation = parseOvertimePost(await request.json().catch(() => null))
  if (!operation) return NextResponse.json({ error: "請檢查加班資料。" }, { status: 400 })
  try {
    let switchId: string | undefined
    // The quote only reads, so it needs no write scope.
    if (operation.action !== "overtimeQuote") {
      const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
      if ("error" in scope) return NextResponse.json({ error: scope.error }, { status: scope.status })
      switchId = scope.switchId
    }
    const result = await overtimeRequests<Record<string, unknown>>(mode, operation, switchId)
    if (operation.action !== "overtimeQuote" && !("error" in result)) notifyByLine(mode, request)
    return "error" in result && typeof result.status === "number"
      ? NextResponse.json({ error: result.error }, { status: result.status })
      : NextResponse.json(result)
  } catch {
    return NextResponse.json({ error: "無法確認加班申請是否已處理，請重新載入查看後再試。" }, { status: 503 })
  }
}
