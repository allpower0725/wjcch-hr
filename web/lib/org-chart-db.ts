import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import type { OrgChartResult } from "./org-chart"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"

type Row = { body: OrgChartResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取組織架構，請稍後再試。" }

/**
 * The hospital's units, current managers and people in service. Everyone sees the same chart; whether the Excel file
 * may be downloaded follows the actual sign-in, never an administrator's identity switch.
 */
export async function readOrgChart(mode: RosterMode): Promise<OrgChartResult> {
  try {
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    const sql = "SELECT hr.org_chart($1) AS body"
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, [hash]))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, [hash])).rows[0].body
  } catch {
    return unavailable
  }
}
