import { NextRequest, NextResponse } from "next/server"
import { isRosterInitializationCounts } from "../../../../lib/data-initialization"
import { rosterInitialization } from "../../../../lib/data-initialization-db"
import { currentLineTestIdentity, lineTestMode } from "../../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../../lib/roster-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源執行資料初始化。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "資料初始化格式有誤。" }, { status: 415, headers })
  }

  const identity = await currentLineTestIdentity(mode)
  if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  if (identity.employee.role !== "admin") {
    return NextResponse.json({ error: "此功能限系統管理者使用。" }, { status: 403, headers })
  }

  const input: unknown = await request.json().catch(() => null)
  if (!input || typeof input !== "object" || !("scope" in input) || input.scope !== "roster" ||
    !("expected" in input) || !isRosterInitializationCounts(input.expected)) {
    return NextResponse.json({ error: "請先核對班表與簽核的筆數。" }, { status: 400, headers })
  }

  const result = await rosterInitialization(mode, input.expected)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
