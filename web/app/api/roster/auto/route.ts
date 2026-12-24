import { NextRequest, NextResponse } from "next/server"
import { rosterIdentityHeader } from "../../../../lib/admin-identity"
import type { AutoFilled } from "../../../../lib/auto-roster"
import { autoInput, autoView, filledEntry, parseAutoPost, sheetShortages, type AutoRead, type AutoRun } from "../../../../lib/auto-roster-plan"
import { autoPreferences } from "../../../../lib/auto-roster-model"
import { fillRoster } from "../../../../lib/auto-roster-solver"
import { validCalendarMonth } from "../../../../lib/hospital-calendar"
import { readCalendar } from "../../../../lib/hospital-calendar-db"
import { lineTestMode } from "../../../../lib/line-test-db"
import { rosterApproval } from "../../../../lib/roster-approval-db"
import { canUseRosterDrafts, rosterSwitchWriteScope, type RosterMode } from "../../../../lib/roster-db"
import { validRosterMonth } from "../../../../lib/roster-draft"
import { editedRow, fromChanges, sheetRows, withEdits, type UnitSheet } from "../../../../lib/unit-sheet"

// A month takes the solver up to 10 seconds, and twice that before it is stopped.
export const maxDuration = 60

const refuse = (error: string, status: number, more?: object) => NextResponse.json({ error, ...more }, { status })
const closed = "可參考的班表資料不足，自動排班暫時還不能使用。"

/** The unit's month, what is kept for 自動排班, and the holidays; or why there is none. */
async function readMonth(mode: RosterMode, unitId: number, month: string) {
  if (!validCalendarMonth(month)) return { error: "這個月份不能使用自動排班。", status: 400 }
  const [sheet, read, hospital] = await Promise.all([
    rosterApproval<UnitSheet>(mode, { action: "unitSheet", unitId, month }),
    rosterApproval<AutoRead>(mode, { action: "autoRead", unitId, month, history: true }),
    readCalendar(mode, month),
  ])
  if ("error" in sheet) return { error: sheet.error, status: sheet.status }
  if ("error" in read) return { error: read.error, status: read.status }
  if (!read.open) return { error: closed, status: 403 }
  if (!hospital || !("holidays" in hospital)) return { error: "暫時無法讀取全院行事曆的假日，請稍後再試。", status: 503 }
  return { sheet, read, holidays: new Set(hospital.holidays.map((holiday) => holiday.date)) }
}

/** What the window of 自動排班 opens with; the database allows only whoever sends that unit's roster. */
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const unit = request.nextUrl.searchParams.get("unit") ?? ""
  const month = request.nextUrl.searchParams.get("month")
  if (!/^[1-9][0-9]{0,9}$/.test(unit) || Number(unit) > 2147483647 || !validRosterMonth(month)) return refuse("請檢查單位和月份。", 400)
  try {
    const found = await readMonth(mode, Number(unit), month)
    if ("error" in found) return refuse(found.error!, found.status!)
    return NextResponse.json(autoView(found.sheet, found.read, found.holidays), { headers: { "Cache-Control": "no-store" } })
  } catch {
    return refuse("暫時無法讀取自動排班，請稍後再試。", 503)
  }
}

/** Saves the unit's setting, or fills the month in and keeps the draft. The roster itself is changed by neither. */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) return refuse("無法從這個來源使用自動排班。", 403)
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return refuse("自動排班資料格式有誤。", 415)
  const post = parseAutoPost(await request.json().catch(() => null))
  if (!post) return refuse("請檢查自動排班的資料。", 400)
  const { unitId, month } = post
  try {
    const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
    if ("error" in scope) return refuse(scope.error!, scope.status!)
    if (post.action === "setting") {
      const saved = await rosterApproval<{ revision: number }>(mode,
        { action: "autoSetting", unitId, month, revision: post.revision, setting: post.setting }, undefined, scope.switchId)
      return "error" in saved ? refuse(saved.error, saved.status) : NextResponse.json(saved)
    }

    const found = await readMonth(mode, unitId, month)
    if ("error" in found) return refuse(found.error!, found.status!)
    const { sheet, read, holidays } = found
    if (sheet.baseKey !== post.baseKey) return refuse("班表已更新，請重新載入後再自動排班。", 409, { stale: true })
    const { setting, suggested, revision } = autoView(sheet, read, holidays)
    if (revision !== post.revision) return refuse("單位設定已在其他地方更新，請重新開啟自動排班。", 409)
    if (suggested) return refuse("請先儲存單位設定。", 409)
    const { input, kept } = autoInput({ sheet, read, setting, holidays, changes: post.changes, daysOff: post.daysOff })
    if (!input.people.some((person) => person.open.length)) return refuse("沒有需要補排的空白格。", 422)
    const { filled, milliseconds } = await fillRoster(input)
    if (!filled) return refuse("找不到符合單位設定的排法。請檢查已排的班次、每人休假天數，或放寬單位設定的班表規則。", 422)

    const base = sheetRows(sheet.days)
    const edits = withEdits(fromChanges(post.changes, sheet, base), base, filled.map((cell: AutoFilled) =>
      ({ employeeId: cell.employeeId, date: cell.date, entry: filledEntry(cell.code, sheet.shifts) ?? null })))
    const rows = new Map(sheet.people.map(({ employeeId: id }) => [id, editedRow(base.get(id), edits.get(id))]))
    const run: AutoRun = { setting: { ...setting, preferences: autoPreferences }, daysOff: post.daysOff, kept, result: filled, shortages: sheetShortages(sheet, rows, setting, holidays), milliseconds }
    const saved = await rosterApproval<{ runId: string }>(mode, { action: "autoRun", unitId, month, run }, undefined, scope.switchId)
    return "error" in saved ? refuse(saved.error, saved.status) : NextResponse.json({ filled })
  } catch (error) {
    console.error("Auto roster failed", error instanceof Error ? error.name : typeof error)
    return refuse("暫時無法自動排班，請稍後再試。", 503)
  }
}
