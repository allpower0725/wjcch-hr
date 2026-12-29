import { NextRequest, NextResponse } from "next/server"
import { rosterIdentityHeader } from "../../../lib/admin-identity"
import { notifyByLine } from "../../../lib/line-notify"
import { lineTestMode } from "../../../lib/line-test-db"
import { parseApprovalCasePost } from "../../../lib/punch-correction"
import { approvalCases } from "../../../lib/punch-correction-db"
import { isRosterMode, rosterSwitchWriteScope } from "../../../lib/roster-db"

/** Approves, returns or rejects a shared approval case such as a punch correction; the database checks the step again. */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源處理簽核。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "簽核資料格式有誤。" }, { status: 415 })
  }
  const operation = parseApprovalCasePost(await request.json().catch(() => null))
  if (!operation) return NextResponse.json({ error: "請檢查簽核資料。" }, { status: 400 })
  try {
    const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
    if ("error" in scope) return NextResponse.json({ error: scope.error }, { status: scope.status })
    const result = await approvalCases<{ caseId?: string; effective?: boolean }>(mode, operation, scope.switchId)
    if (!("error" in result)) notifyByLine(mode, request)
    return "error" in result
      ? NextResponse.json({ error: result.error }, { status: result.status })
      : NextResponse.json(result)
  } catch {
    return NextResponse.json({ error: "無法確認簽核是否已處理，請重新載入查看後再試。" }, { status: 503 })
  }
}
