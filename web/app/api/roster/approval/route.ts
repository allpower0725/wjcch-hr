import { NextRequest, NextResponse } from "next/server"
import { notifyByLine } from "../../../../lib/line-notify"
import { lineTestMode } from "../../../../lib/line-test-db"
import { parseApprovalPost } from "../../../../lib/roster-approval"
import { rosterApproval } from "../../../../lib/roster-approval-db"
import { canUseRosterDrafts, rosterSwitchWriteScope } from "../../../../lib/roster-db"
import { rosterIdentityHeader } from "../../../../lib/admin-identity"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源處理簽核。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "班表簽核資料格式有誤。" }, { status: 415 })
  }
  const operation = parseApprovalPost(await request.json().catch(() => null))
  if (!operation) return NextResponse.json({ error: "請檢查班表簽核資料。" }, { status: 400 })
  try {
    const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
    if ("error" in scope) return NextResponse.json({ error: scope.error }, { status: scope.status })
    const result = await rosterApproval<{ caseId?: string; submissionId?: string; effective?: boolean; revision?: number; saved?: true }>(mode, operation, undefined, scope.switchId)
    // Saving the sheet or its order asks nothing of anyone.
    if (!("error" in result) && operation.action !== "unitSave" && operation.action !== "unitOrder") notifyByLine(mode, request)
    return "error" in result
      ? NextResponse.json({ error: result.error, stale: result.stale, problems: result.problems }, { status: result.status })
      : NextResponse.json(result)
  } catch {
    return NextResponse.json({ error: "暫時無法處理班表簽核，請稍後再試。" }, { status: 503 })
  }
}
