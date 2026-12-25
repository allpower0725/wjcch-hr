import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import type { ChartReport } from "./monthly-charts"
import type { MonthlyReport, ReportFailure } from "./monthly-report"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"

const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取月報，請稍後再試。" }

/** Reads by the access of the actual sign-in, never of an identity an administrator has switched to. */
async function read<T>(mode: RosterMode, request: { view: "access" } | { view: "shifts" | "chart"; month: string; unitId: number | null }) {
  type Row = { body: T | ReportFailure }
  try {
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    const sql = "SELECT hr.my_monthly_report($1, $2::jsonb) AS body"
    const params = [hash, JSON.stringify(request)]
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, params)).rows[0].body
  } catch {
    return unavailable
  }
}

/** Whether 月報與月結 shows on the home page. */
export async function canOpenMonthlyReport(mode: RosterMode) {
  const access = await read<{ allowed: boolean }>(mode, { view: "access" })
  return "allowed" in access && access.allowed === true
}

/** The month's 班別統計 of the hospital, or of one unit with those below it. 403 without access, 404 for no such unit. */
export const readShiftReport = (mode: RosterMode, month: string, unitId: number | null) =>
  read<MonthlyReport>(mode, { view: "shifts", month, unitId })

/** Everyone's numbers of the month for 統計圖表, of the whole hospital whichever unit is picked. The same refusals. */
export const readReportCharts = (mode: RosterMode, month: string, unitId: number | null) =>
  read<ChartReport>(mode, { view: "chart", month, unitId })
