import { NextRequest, NextResponse } from "next/server"
import { parseEmployeeRequest } from "../../../lib/employee-maintenance"
import { readEmployeeDetail } from "../../../lib/employee-maintenance-db"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../lib/roster-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源讀取員工資料。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "員工資料的請求格式有誤。" }, { status: 415, headers })
  }

  if (!await currentLineTestIdentity(mode)) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })

  const input = parseEmployeeRequest(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: "無法辨識要查看的員工，請重新載入。" }, { status: 400, headers })

  // The database checks the sign-in and feature access again before returning any record.
  const result = await readEmployeeDetail(mode, input.employeeId)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
