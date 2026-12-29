import { NextRequest, NextResponse } from "next/server"
import { rosterIdentityHeader } from "../../../lib/admin-identity"
import { leaveReads, parseLeavePost, stalePost } from "../../../lib/leave-request"
import { leaveRequests } from "../../../lib/leave-request-db"
import { notifyByLine } from "../../../lib/line-notify"
import { lineTestMode } from "../../../lib/line-test-db"
import { isRosterMode, rosterSwitchWriteScope } from "../../../lib/roster-db"

/**
 * Sends or withdraws a leave request or a 調班, agrees to or declines one a colleague asked for, or reads what the forms
 * need (the hours a leave would take, colleagues and dates to swap with, the changes a swap makes); the database checks
 * the rules, the sign-in and any identity switch again.
 */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源處理請假。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "請假資料格式有誤。" }, { status: 415 })
  }
  const body: unknown = await request.json().catch(() => null)
  // A page opened before 逐班代班人 would lose its 代班人, so it is asked to reload.
  if (stalePost(body)) return NextResponse.json({ error: "頁面已更新，請重新整理後再試。" }, { status: 409 })
  const operation = parseLeavePost(body)
  if (!operation) return NextResponse.json({ error: "請檢查請假資料。" }, { status: 400 })
  try {
    let switchId: string | undefined
    // The quotes and the lists for the forms only read, so they need no write scope.
    if (!leaveReads.has(operation.action)) {
      const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
      if ("error" in scope) return NextResponse.json({ error: scope.error }, { status: scope.status })
      switchId = scope.switchId
    }
    const result = await leaveRequests<Record<string, unknown>>(mode, operation, switchId)
    if (!leaveReads.has(operation.action) && !("error" in result)) notifyByLine(mode, request)
    return "error" in result && typeof result.status === "number"
      ? NextResponse.json({ error: result.error }, { status: result.status })
      : NextResponse.json(result)
  } catch {
    return NextResponse.json({ error: "無法確認請假是否已處理，請重新載入查看後再試。" }, { status: 503 })
  }
}
