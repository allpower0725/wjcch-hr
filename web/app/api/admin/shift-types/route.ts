import { NextRequest, NextResponse } from "next/server"
import { currentLineTestIdentity, lineTestMode } from "../../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../../lib/roster-db"
import { parseShiftTypeRequest } from "../../../../lib/shift-types"
import { saveShiftType } from "../../../../lib/shift-types-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源修改班別。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "班別資料格式有誤。" }, { status: 415, headers })
  }

  const identity = await currentLineTestIdentity(mode)
  if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  if (identity.employee.role !== "admin") {
    return NextResponse.json({ error: "此功能限系統管理者使用。" }, { status: 403, headers })
  }

  const input = parseShiftTypeRequest(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: "請檢查班別的代號、名稱、備註與時段。" }, { status: 400, headers })

  const result = await saveShiftType(mode, input)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
