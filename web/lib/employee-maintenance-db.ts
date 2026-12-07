import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { EmployeeDetailResult, EmployeeListResult } from "./employee-maintenance"

type Row<T> = { body: T }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailableList = { status: 503, error: "暫時無法讀取員工資料，請稍後重新載入。" }
const unavailableDetail = { status: 503, error: "暫時無法讀取這位員工的資料，請稍後再試。" }

// Both read with the actual sign-in, so the identity switch never widens what the page shows.
async function read<T extends object>(mode: RosterMode, sql: string, params: unknown[], unavailable: T) {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row<T>>(sql, [hash, ...params]))?.body ?? unavailable
    return (await rosterPool(mode).query<Row<T>>(sql, [hash, ...params])).rows[0].body
  } catch {
    return unavailable
  }
}

export function readEmployeeList(mode: RosterMode): Promise<EmployeeListResult> {
  return read<EmployeeListResult>(mode, "SELECT hr.employee_maintenance_list($1) AS body", [], unavailableList)
}

export function readEmployeeDetail(mode: RosterMode, employeeId: number): Promise<EmployeeDetailResult> {
  return read<EmployeeDetailResult>(mode, "SELECT hr.employee_maintenance_detail($1, $2) AS body", [employeeId],
    unavailableDetail)
}

/** Whether the actual sign-in may open employee maintenance; any failure hides the entry. */
export async function canOpenEmployeeMaintenance(mode: RosterMode) {
  const hash = await rosterSessionHash(mode)
  if (!hash) return false
  const sql = "SELECT 'employee_maintenance' = ANY(hr.login_access_features($1)) AS allowed"
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<{ allowed: boolean }>(sql, [hash]))?.allowed === true
    return (await rosterPool(mode).query<{ allowed: boolean }>(sql, [hash])).rows[0]?.allowed === true
  } catch {
    return false
  }
}
