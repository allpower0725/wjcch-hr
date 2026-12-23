import { NextRequest, NextResponse } from "next/server"
import { parseOpeningPost, type EmployeeSaveResult, type OpeningRequest } from "./employee-maintenance"
import { currentLineTestIdentity, lineTestMode } from "./line-test-db"
import { canUseRosterDrafts, type RosterMode } from "./roster-db"

/** Sets an employee's opening 特休 or 補休 from 員工資料維護, as the actual sign-in. */
export async function saveOpening(request: NextRequest, leave: "特休" | "補休",
  save: (mode: RosterMode, input: OpeningRequest) => Promise<EmployeeSaveResult>) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: `無法從這個來源儲存${leave}起始餘額。` }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: `${leave}資料的請求格式有誤。` }, { status: 415, headers })
  }

  if (!await currentLineTestIdentity(mode)) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })

  const input = parseOpeningPost(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: `${leave}資料的格式有誤，請重新載入後再試。` }, { status: 400, headers })

  // The database checks the sign-in, feature access and scope again before writing.
  const result = await save(mode, input)
  return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
}
