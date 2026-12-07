import { NextRequest, NextResponse } from "next/server"
import { rosterIdentityHeader } from "../../../../lib/admin-identity"
import { currentLineTestIdentity, lineTestMode } from "../../../../lib/line-test-db"
import { canUseRosterDrafts, readRosterWorkspace, rosterSwitchWriteScope } from "../../../../lib/roster-db"
import { validRosterMonth } from "../../../../lib/roster-draft"
import { readRosterDraft, readRosterUnitView } from "../../../../lib/roster-draft-db"
import { buildRosterExport } from "../../../../lib/roster-export"
import { rosterExportFile } from "../../../../lib/roster-export-xlsx"

const headers = { "Cache-Control": "no-store" }

// Anyone who can open the roster may download the selected unit's month; only effective shifts are written.
export async function GET(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404, headers })

  const unit = request.nextUrl.searchParams.get("unit") ?? ""
  const month = request.nextUrl.searchParams.get("month")
  if (!/^[1-9][0-9]{0,9}$/.test(unit) || Number(unit) > 2147483647 || !validRosterMonth(month)) {
    return NextResponse.json({ error: "請檢查排班單位與月份。" }, { status: 400, headers })
  }
  const unitId = Number(unit)

  try {
    const scope = await rosterSwitchWriteScope(mode, request.headers.get(rosterIdentityHeader))
    if ("error" in scope) return NextResponse.json({ error: scope.error }, { status: scope.status, headers })
    const identity = await currentLineTestIdentity(mode)
    if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
    const employeeNo = identity.employee.employeeNo

    const roster = await readRosterWorkspace(mode, employeeNo, unitId)
    const selected = roster?.units.find((item) => item.id === unitId)
    if (!roster || !selected || roster.selectedUnitId !== unitId) {
      return NextResponse.json({ error: "找不到可下載的排班單位。" }, { status: 404, headers })
    }
    // People who only see themselves read their colleagues through the read-only unit view.
    const ownOnly = roster.people.length === 1 && roster.people[0].employeeId === roster.viewerId
    const [draft, unitView] = await Promise.all([
      readRosterDraft(mode, employeeNo, unitId, month),
      ownOnly ? readRosterUnitView(mode, employeeNo, unitId, month) : undefined,
    ])
    if (!draft || (ownOnly && !unitView)) {
      return NextResponse.json({ error: "暫時無法讀取班表，請稍後再試。" }, { status: 503, headers })
    }

    const sheet = buildRosterExport({
      unitName: selected.name,
      month,
      people: unitView?.people ?? roster.people,
      days: unitView?.days ?? draft.days,
      shifts: draft.shifts,
      generatedAt: new Date(),
    })
    const file = await rosterExportFile(sheet)
    return new NextResponse(new Uint8Array(file), {
      headers: {
        ...headers,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="roster-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(sheet.fileName)}`,
      },
    })
  } catch {
    return NextResponse.json({ error: "暫時無法產生班表檔案，請稍後再試。" }, { status: 503, headers })
  }
}
