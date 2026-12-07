import { NextRequest, NextResponse } from "next/server"
import { currentLineTestIdentity, lineTestMode } from "../../../../lib/line-test-db"
import { parseLineBindingRequest } from "../../../../lib/line-bindings"
import { readLineBindingEvents, revokeLineBinding } from "../../../../lib/line-bindings-db"
import { canUseRosterDrafts } from "../../../../lib/roster-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源處理 LINE 綁定。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "LINE 綁定的資料格式有誤。" }, { status: 415, headers })
  }

  const identity = await currentLineTestIdentity(mode)
  if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  if (identity.employee.role !== "admin") {
    return NextResponse.json({ error: "此功能限系統管理者使用。" }, { status: 403, headers })
  }

  const input = parseLineBindingRequest(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: "請重新選擇篩選條件或解除原因，備註最多 200 字。" }, { status: 400, headers })

  const result = input.action === "events"
    ? await readLineBindingEvents(mode, { type: input.type, employeeId: input.employeeId, before: input.before })
    : await revokeLineBinding(mode, input)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
