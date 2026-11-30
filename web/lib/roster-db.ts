import "server-only"

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { cache } from "react"
import { cookies } from "next/headers"
import { Pool } from "pg"
import { queryCloudPilot } from "./cloud-pilot-db"
import { lineCookieNames, lineWebTokenHash, type LineTestMode } from "./line-test-db"
import { rosterWorkspaceQuery } from "./roster-queries"
import type { IdentitySwitch, IdentitySwitchView } from "./admin-identity"
import { approvalCaseId, type ApprovalFailure } from "./roster-approval"

export type RosterMode = Exclude<LineTestMode, "cloud">
export type RosterDraftMode = Exclude<RosterMode, "cloud-pilot">

export type RosterUnit = { id: number; name: string; label: string }
export type RosterPerson = { employeeId: number; employeeNo: string; name: string; jobTitle: string | null }

export type RosterWorkspace = {
  viewerId: number
  units: RosterUnit[]
  selectedUnitId: number | null
  people: RosterPerson[]
}

const shared = globalThis as typeof globalThis & { hrRosterPools?: Record<string, Pool> }

export function isRosterMode(mode: LineTestMode | undefined): mode is RosterMode {
  return mode === "cloud-pilot" || isRosterDraftMode(mode)
}

export function isRosterDraftMode(mode: LineTestMode | undefined): mode is RosterDraftMode {
  return mode === "local" || mode === "tunnel" || mode === "pilot"
}

export function canUseRosterDrafts(mode: LineTestMode | undefined): mode is RosterMode {
  return isRosterDraftMode(mode) || (mode === "cloud-pilot" && process.env.HR_ROSTER_CLOUD_DRAFTS === "1")
}

export async function rosterSessionHash(mode: RosterMode) {
  return lineWebTokenHash((await cookies()).get(lineCookieNames(mode).session)?.value)
}

export const rosterSwitchCookie = (mode: RosterMode) => mode === "local" ? "hr_roster_identity_switch" : "__Host-hr_roster_identity_switch"

export const rosterSwitchHash = cache(async (mode: RosterMode) => {
  const value = (await cookies()).get(rosterSwitchCookie(mode))?.value
  return value === undefined ? undefined : lineWebTokenHash(value) ?? Buffer.alloc(0)
})

export async function rosterSwitchWriteScope(mode: RosterMode, expected: string | null) {
  const hash = await rosterSwitchHash(mode)
  if (hash && approvalCaseId(expected)) return { hash, switchId: expected }
  if (!hash && (expected === null || expected === "self")) return { hash: undefined, switchId: undefined }
  return { status: 409, error: "驗收身分已變更，請重新載入再操作。" }
}

export const rosterDueDay = () => Number(process.env.HR_ROSTER_SUBMISSION_DAY ?? "25")

export async function rosterSwitchRequest<T>(mode: RosterMode, request: { action: string; [key: string]: unknown },
  switchHash: Buffer | undefined, write = false): Promise<T | ApprovalFailure> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return { status: 401, error: "請重新登入。" }
  const dueDay = rosterDueDay()
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) return { status: 503, error: "班表截止日設定有誤。" }
  const params = [hash, switchHash ?? null, JSON.stringify(request), dueDay]
  const unavailable = { status: 503, error: "暫時無法處理驗收身分。" }
  if (mode === "cloud-pilot") {
    const result = await queryCloudPilot<{ body: T | ApprovalFailure }>(
      "SELECT hr.admin_identity_switch_web($1,$2,$3::jsonb,$4) AS body", params,
    )
    return result?.body ?? unavailable
  }
  const pool = rosterPool(mode)
  const sql = "SELECT hr.admin_identity_switch_request($1,$2,$3::jsonb,$4,$5) AS body"
  const local = [...params, mode === "pilot"]
  if (!write) return (await pool.query<{ body: T | ApprovalFailure }>(sql, local)).rows[0]?.body ?? unavailable
  const db = await pool.connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<{ body: T | ApprovalFailure }>(sql, local)
    await db.query("COMMIT")
    return row?.body ?? unavailable
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    db.release()
  }
}

export const rosterSwitchView = cache(async (mode: RosterMode): Promise<IdentitySwitchView | undefined> => {
  const hash = await rosterSwitchHash(mode)
  if (!hash) return
  return rosterSwitchRequest<IdentitySwitch>(mode, { action: "status" }, hash)
    .catch(() => ({ status: 503, error: "暫時無法確認驗收身分。" }))
})

export function rosterPool(mode: RosterDraftMode) {
  const database = mode === "pilot" ? "wjcch_db" : "wjcch_db_test"
  const pools = shared.hrRosterPools ??= {}
  return pools[database] ??= new Pool({
    host: "127.0.0.1",
    port: 5432,
    database,
    user: "hr",
    password: async () => (await readFile(resolve("../.local/database/secrets/hr_local_password"), "utf8")).trim(),
    options: "-c default_transaction_read_only=on",
    max: 3,
    connectionTimeoutMillis: 4000,
    statement_timeout: 5000,
  }).on("error", () => { console.error("Roster database connection interrupted") })
}

export function rosterWorkspaceParams(mode: RosterDraftMode, hash: Buffer, employeeNo: string, unitId: number | null) {
  return [hash, employeeNo, unitId, mode === "pilot" ? 1 : null]
}

export async function readRosterWorkspace(mode: RosterMode, employeeNo: string, unitId: number | null) {
  const switchHash = await rosterSwitchHash(mode)
  if (switchHash) {
    const result = await rosterSwitchRequest<RosterWorkspace>(mode, { action: "workspace", unitId }, switchHash)
    return "error" in result ? undefined : result
  }
  const hash = await rosterSessionHash(mode)
  if (!hash) return
  if (mode === "cloud-pilot") {
    return queryCloudPilot<RosterWorkspace>("SELECT * FROM hr.roster_web_pilot_workspace($1, $2)", [hash, unitId])
  }
  const params = rosterWorkspaceParams(mode, hash, employeeNo, unitId)
  return (await rosterPool(mode).query<RosterWorkspace>(rosterWorkspaceQuery, params)).rows[0]
}
