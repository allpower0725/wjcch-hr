import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import type { EmailLogPageResult, EmailLogResult, EmailLogStatus } from "./email-log"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"

type Row<T> = { body: T }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailableLog = { status: 503, error: "暫時無法讀取發信紀錄，請稍後重新載入。" }
const unavailablePage = { status: 503, error: "暫時無法讀取發信清單，請稍後再試。" }

async function read<T>(mode: RosterMode, filter: object, unavailable: T): Promise<T | typeof signedOut> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.admin_email_log($1, $2::jsonb) AS body"
  const params = [hash, JSON.stringify(filter)]
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row<T>>(sql, params))?.body ?? unavailable
    return (await rosterPool(mode).query<Row<T>>(sql, params)).rows[0].body
  } catch {
    return unavailable
  }
}

/** Everything on 發信紀錄; the database answers 401 or 403 unless the actual sign-in is a system administrator. */
export function readEmailLog(mode: RosterMode, status: EmailLogStatus): Promise<EmailLogResult> {
  return read(mode, { part: "all", status, before: null }, unavailableLog)
}

/** A page of messages, newest first, before the given message. */
export function readEmailLogPage(mode: RosterMode, status: EmailLogStatus, before: string | null): Promise<EmailLogPageResult> {
  return read(mode, { part: "messages", status, before }, unavailablePage)
}
