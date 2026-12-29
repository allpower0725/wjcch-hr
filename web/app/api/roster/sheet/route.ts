import { NextRequest, NextResponse } from "next/server"
import { readSheetCalendar } from "../../../../lib/hospital-calendar-db"
import { lineTestMode } from "../../../../lib/line-test-db"
import { rosterApproval } from "../../../../lib/roster-approval-db"
import { canUseRosterDrafts } from "../../../../lib/roster-db"
import { validRosterMonth } from "../../../../lib/roster-draft"
import { withRules, type WithRead } from "../../../../lib/roster-reminders"
import type { UnitSheet } from "../../../../lib/unit-sheet"

/** One unit's month for 全單位排班; the database allows only whoever sends that unit's roster. */
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const unit = request.nextUrl.searchParams.get("unit") ?? ""
  const month = request.nextUrl.searchParams.get("month")
  if (!/^[1-9][0-9]{0,9}$/.test(unit) || Number(unit) > 2147483647 || !validRosterMonth(month)) {
    return NextResponse.json({ error: "請檢查單位和月份。" }, { status: 400 })
  }
  try {
    const [sheet, calendar] = await Promise.all([
      rosterApproval<WithRead<UnitSheet>>(mode, { action: "unitSheet", unitId: Number(unit), month }),
      readSheetCalendar(mode, month),
    ])
    if ("error" in sheet) return NextResponse.json({ error: sheet.error }, { status: sheet.status })
    return NextResponse.json({ sheet: withRules(sheet, month, calendar), calendar }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    return NextResponse.json({ error: "暫時無法讀取全單位班表，請稍後再試。" }, { status: 503 })
  }
}
