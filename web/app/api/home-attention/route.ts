import { NextRequest, NextResponse } from "next/server"
import { isProgressCard } from "../../../lib/approval-progress"
import { markCalendarSeen, markProgressSeen, readHomeAttention } from "../../../lib/home-attention-db"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts } from "../../../lib/roster-db"

const headers = { "Cache-Control": "no-store" }

/**
 * 關注標籤: what waits on the viewer behind the home page cards, keyed by card, as { approvals?: number, leave?: number, … }.
 * The page reads it after it shows, so a slow count never holds the page; a card without a count shows no label.
 */
export async function GET(request: NextRequest) {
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

/**
 * { seen: "calendar" }: the actual sign-in opened 全院行事曆, so its label counts only what others change after now.
 * { seen: "leave", until: "2026-12-23T12:00:00.000Z" }: they opened a page with 簽核進度更新 as it stood then. Both follow
 * the actual sign-in, never an identity switch.
 */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404, headers })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "無法從這個來源更新關注標籤。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "關注標籤的資料格式有誤。" }, { status: 415, headers })
  }
  const body: unknown = await request.json().catch(() => null)
  const { seen, until } = (body && typeof body === "object" ? body : {}) as { seen?: unknown; until?: unknown }
  const opened = typeof until === "string" && until.length <= 40 && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : null
  if (seen !== "calendar" && !(isProgressCard(seen) && opened)) {
    return NextResponse.json({ error: "關注標籤的資料格式有誤。" }, { status: 400, headers })
  }
  try {
    const result = isProgressCard(seen) && opened ? await markProgressSeen(mode, seen, opened) : await markCalendarSeen(mode)
    if (!("error" in result)) return NextResponse.json(result, { headers })
    const { status, ...failure } = result
    return NextResponse.json(failure, { status, headers })
  } catch {
    return NextResponse.json({ error: "暫時無法更新關注標籤。" }, { status: 503, headers })
  }
}
