import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { currentLineTestIdentity } from "./line-test-db"
import { rosterDueDay, rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"
import type { ApprovalFailure, ApprovalRequest, ReviewYear } from "./roster-approval"

export async function readRosterReviewYear(mode: RosterMode, year: number | null, defaultYear: number,
  expectedEmployeeNo: string): Promise<ReviewYear | ApprovalFailure> {
  const [hash, switchHash] = await Promise.all([rosterSessionHash(mode), rosterSwitchHash(mode)])
  const signIn = { status: 401, error: "請重新登入。" }
  if (!hash) return signIn

  if (mode === "cloud-pilot") {
    const row = await queryCloudPilot<{ body: ReviewYear | ApprovalFailure }>(
      "SELECT hr.roster_review_year_web($1, $2, $3, $4) AS body", [hash, switchHash ?? null, year, defaultYear],
    )
    return row?.body ?? signIn
  }

  const pool = rosterPool(mode)
  if (switchHash) {
    const { rows: [row] } = await pool.query<{ body: ReviewYear | ApprovalFailure }>(`
      WITH identity AS (
        SELECT hr.admin_identity_switch_request($1, $2, '{"action":"status"}'::jsonb, 25, $5) AS body
      )
      SELECT CASE WHEN body ? 'error' THEN body
        ELSE hr.roster_review_year((body#>>'{person,employeeId}')::integer, $3, $4) END AS body
      FROM identity
    `, [hash, switchHash, year, defaultYear, mode === "pilot"])
    return row?.body ?? signIn
  }

  const { rows: [row] } = await pool.query<{ body: ReviewYear | ApprovalFailure }>(`
    SELECT hr.roster_review_year(i.employee_id, $2, $3) AS body
    FROM hr.line_login_identity($1::bytea) AS i
    JOIN hr.employee AS e USING (employee_id) WHERE e.employee_no = $4
  `, [hash, year, defaultYear, expectedEmployeeNo])
  return row?.body ?? signIn
}

export async function rosterApproval<T>(mode: RosterMode, request: ApprovalRequest, expectedEmployeeNo?: string,
  switchId?: string): Promise<T | ApprovalFailure> {
  const switchHash = await rosterSwitchHash(mode)
  if (switchHash) return rosterSwitchRequest<T>(mode, { ...request, switchId }, switchHash, switchId !== undefined)
  const hash = await rosterSessionHash(mode)
  if (!hash) return { status: 401, error: "請重新登入。" }
  const dueDay = rosterDueDay()
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    return { status: 503, error: "班表截止日設定有誤。" }
  }

  const params = [hash, JSON.stringify(request), dueDay]
  if (mode === "cloud-pilot") {
    const row = await queryCloudPilot<{ body: T | ApprovalFailure }>(
      "SELECT hr.roster_web_pilot_approval($1, $2::jsonb, $3) AS body", params,
    )
    return row?.body ?? { status: 401, error: "請重新登入。" }
  }
  const pool = rosterPool(mode)
  const employeeNo = expectedEmployeeNo ?? (await currentLineTestIdentity(mode))?.employee.employeeNo
  if (!employeeNo) return { status: 401, error: "請重新登入。" }
  const localParams = [...params, employeeNo]
  const sql = `
    SELECT hr.roster_approval_request(i.employee_id, $2::jsonb, $3) AS body
    FROM hr.line_login_identity($1::bytea) AS i
    JOIN hr.employee AS e USING (employee_id) WHERE e.employee_no = $4
  `
  if (request.action === "state" || request.action === "queue" || request.action === "detail" ||
      request.action === "reviewAccess" || request.action === "reviewUnits" || request.action === "reviewMonth" || request.action === "reviewCase") {
    const { rows: [row] } = await pool.query<{ body: T | ApprovalFailure }>(sql, localParams)
    return row?.body ?? { status: 401, error: "請重新登入。" }
  }

  const db = await pool.connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<{ body: T | ApprovalFailure }>(sql, localParams)
    await db.query("COMMIT")
    return row?.body ?? { status: 401, error: "請重新登入。" }
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    db.release()
  }
}
