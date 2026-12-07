import { NextRequest, NextResponse } from "next/server"
import { parseEmployeeRequest } from "../../../lib/employee-maintenance"
import { readEmployeeDetail, saveEmployee } from "../../../lib/employee-maintenance-db"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../lib/roster-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源讀取或儲存員工資料。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "員工資料的請求格式有誤。" }, { status: 415, headers })
  }

  if (!await currentLineTestIdentity(mode)) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })

  const body: unknown = await request.json().catch(() => null)
  const input = parseEmployeeRequest(body)
  if (!input) {
    const saving = typeof body === "object" && body !== null && "action" in body && body.action === "save"
    const error = saving ? "員工資料的格式有誤，請重新載入後再試。" : "無法辨識要查看的員工，請重新載入。"
    return NextResponse.json({ error }, { status: 400, headers })
  }

  // The database checks the sign-in and feature access again before reading or writing any record.
  const result = input.action === "save" ? await saveEmployee(mode, input) : await readEmployeeDetail(mode, input.employeeId)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
