import { NextRequest, NextResponse } from "next/server"
import { parseCalendarRequest } from "../../../lib/hospital-calendar"
import { changeCalendar, readCalendar } from "../../../lib/hospital-calendar-db"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { isRosterMode } from "../../../lib/roster-db"

export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源變更全院行事曆。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "行事曆的資料格式有誤。" }, { status: 415, headers })
  }

  if (!await currentLineTestIdentity(mode)) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })

  const input = parseCalendarRequest(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: "無法辨識要儲存的內容，請重新載入。" }, { status: 400, headers })

  // The database checks the sign-in and the right to edit again before writing anything.
  const result = input.action === "read" ? await readCalendar(mode, input.month) : await changeCalendar(mode, input)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
