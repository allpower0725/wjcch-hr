import { NextRequest, NextResponse } from "next/server"
import type { AutoRead } from "../../../../lib/auto-roster-plan"
import { monthStats, validCalendarMonth } from "../../../../lib/hospital-calendar"
import { readCalendar } from "../../../../lib/hospital-calendar-db"
import { lineTestMode } from "../../../../lib/line-test-db"
import { rosterApproval } from "../../../../lib/roster-approval-db"
import { canUseRosterDrafts } from "../../../../lib/roster-db"
import { validRosterMonth } from "../../../../lib/roster-draft"
import type { SheetCalendar, UnitSheet } from "../../../../lib/unit-sheet"

/** One unit's month for 全單位排班, and whether 自動排班 is open to the unit; the database allows only whoever sends that unit's roster. */
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const unit = request.nextUrl.searchParams.get("unit") ?? ""
  const month = request.nextUrl.searchParams.get("month")
  if (!/^[1-9][0-9]{0,9}$/.test(unit) || Number(unit) > 2147483647 || !validRosterMonth(month)) {
    return NextResponse.json({ error: "請檢查單位和月份。" }, { status: 400 })
  }
  try {
    const [sheet, hospital, auto] = await Promise.all([
      rosterApproval<UnitSheet>(mode, { action: "unitSheet", unitId: Number(unit), month }),
      validCalendarMonth(month) ? readCalendar(mode, month) : undefined,
      rosterApproval<AutoRead>(mode, { action: "autoRead", unitId: Number(unit), month }),
    ])
    if ("error" in sheet) return NextResponse.json({ error: sheet.error }, { status: sheet.status })
    const calendar: SheetCalendar | null = hospital && "holidays" in hospital ? {
      daysOff: monthStats(month, hospital.holidays.map((holiday) => holiday.date)).off,
      holidays: hospital.holidays.map(({ date, title }) => ({ date, title })),
    } : null
    return NextResponse.json({ sheet, calendar, auto: "open" in auto && auto.open }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    return NextResponse.json({ error: "暫時無法讀取全單位班表，請稍後再試。" }, { status: 503 })
  }
}
