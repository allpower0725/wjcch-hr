import { NextRequest, NextResponse } from "next/server"
import { readHomeAttention } from "../../../lib/home-attention-db"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../lib/roster-db"

/**
 * 關注標籤: what waits on the viewer behind the home page cards, as { approvals?: number }. The page reads it after it
 * shows, so a slow count never holds the page; a card without a count shows no label.
 */
export async function GET(request: NextRequest) {
  const headers = { "Cache-Control": "no-store" }
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404, headers })
  try {
    const identity = await currentLineTestIdentity(mode)
    if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
    return NextResponse.json(await readHomeAttention(mode, identity.employee.employeeNo), { headers })
  } catch {
    return NextResponse.json({}, { headers })
  }
}
