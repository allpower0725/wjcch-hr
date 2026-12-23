import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { EmployeeDetailResult, EmployeeListResult, EmployeeSaveRequest, EmployeeSaveResult, OpeningRequest } from "./employee-maintenance"

type Row<T> = { body: T }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailableList = { status: 503, error: "暫時無法讀取員工資料，請稍後重新載入。" }
const unavailableDetail = { status: 503, error: "暫時無法讀取這位員工的資料，請稍後再試。" }
const unavailableSave = { status: 503, error: "無法確認員工資料是否已儲存，請關閉後重新開啟查看，再決定是否重試。" }
const unavailableAnnual = { status: 503, error: "無法確認特休起始餘額是否已儲存，請關閉後重新開啟查看，再決定是否重試。" }
const unavailableComp = { status: 503, error: "無法確認補休起始餘額是否已儲存，請關閉後重新開啟查看，再決定是否重試。" }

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

/** Creates or saves an employee as the actual sign-in; the database checks access and every field again. */
export function saveEmployee(mode: RosterMode, request: EmployeeSaveRequest): Promise<EmployeeSaveResult> {
  const { employeeId, updatedAt, employee } = request
  return write(mode, "SELECT hr.employee_maintenance_save($1, $2::jsonb) AS body", { employeeId, updatedAt, employee }, unavailableSave)
}

/** Sets an employee's opening 特休 as the actual sign-in; the database checks access, scope and the hours again. */
export function saveAnnualOpening(mode: RosterMode, request: OpeningRequest): Promise<EmployeeSaveResult> {
  return write(mode, "SELECT hr.employee_annual_leave_save($1, $2::jsonb) AS body", request, unavailableAnnual)
}

/** Sets an employee's opening 補休 the same way. */
export function saveCompOpening(mode: RosterMode, request: OpeningRequest): Promise<EmployeeSaveResult> {
  return write(mode, "SELECT hr.employee_comp_leave_save($1, $2::jsonb) AS body", request, unavailableComp)
}

async function write(mode: RosterMode, sql: string, payload: object, unavailable: EmployeeSaveResult): Promise<EmployeeSaveResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const params = [hash, JSON.stringify(payload)]
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row<EmployeeSaveResult>>(sql, params))?.body ?? unavailable

    // The local pool opens read-only sessions, so the save asks for a read-write transaction.
    const client = await rosterPool(mode).connect()
    try {
      await client.query("BEGIN READ WRITE")
      const { rows: [row] } = await client.query<Row<EmployeeSaveResult>>(sql, params)
      await client.query("status" in row.body ? "ROLLBACK" : "COMMIT")
      return row.body
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  } catch {
    return unavailable
  }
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
