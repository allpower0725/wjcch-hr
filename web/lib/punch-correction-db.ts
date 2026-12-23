import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"
import type { ApprovalCaseRequest, CorrectionFailure, CorrectionRequest } from "./punch-correction"

const signedOut = { status: 401, error: "請重新登入。" }
const writes = new Set(["correctionSubmit", "correctionWithdraw", "approvalReview", "leaveSubmit", "leaveWithdraw", "swapSubmit",
  "swapConfirm", "swapDecline", "overtimeSubmit", "overtimeWithdraw"])

/**
 * The 補打卡 page's requests, for the signed-in employee or the person a system administrator has switched to. Writes
 * through a switch carry its id, so they fail when the switch has changed since the page was opened.
 */
export function punchCorrections<T>(mode: RosterMode, request: CorrectionRequest, switchId?: string) {
  return caseRequest<T>(mode, "hr.my_punch_corrections", request, switchId)
}

/** The punch corrections of 主管簽核: the inbox, one case, and approving, returning or rejecting it. */
export function approvalCases<T>(mode: RosterMode, request: ApprovalCaseRequest, switchId?: string) {
  return caseRequest<T>(mode, "hr.my_approval_cases", request, switchId)
}

/** One request to an approval-case entry of the database: 補打卡, 請假/調班, 加班申請 or 主管簽核. */
export async function caseRequest<T>(mode: RosterMode,
  entry: "hr.my_punch_corrections" | "hr.my_leave_requests" | "hr.my_overtime_requests" | "hr.my_approval_cases",
  request: { action: string; [key: string]: unknown }, switchId?: string): Promise<T | CorrectionFailure> {
  const write = writes.has(request.action)
  const switchHash = await rosterSwitchHash(mode)
  if (switchHash) return rosterSwitchRequest<T>(mode, write ? { ...request, switchId } : request, switchHash, write)
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut

  type Row = { body: T | CorrectionFailure }
  const sql = `SELECT ${entry}($1, $2::jsonb) AS body`
  const params = [hash, JSON.stringify(request)]
  if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? signedOut
  const pool = rosterPool(mode)
  if (!write) return (await pool.query<Row>(sql, params)).rows[0]?.body ?? signedOut

  // The local pool opens read-only sessions, so writes ask for a read-write transaction.
  const db = await pool.connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<Row>(sql, params)
    const body = row?.body ?? signedOut
    await db.query(body && typeof body === "object" && "error" in body ? "ROLLBACK" : "COMMIT")
    return body
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    db.release()
  }
}
