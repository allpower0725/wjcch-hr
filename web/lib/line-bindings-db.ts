import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { LineBindingEventFilter, LineBindingEventsResult, LineBindingRequest, LineBindingResult } from "./line-bindings"

type Row<T> = { body: T }
const signedOut = { status: 401, error: "請重新登入。" }

async function read<T>(mode: RosterMode, sql: string, params: unknown[], unavailable: T): Promise<T | typeof signedOut> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row<T>>(sql, [hash, ...params]))?.body ?? unavailable
    return (await rosterPool(mode).query<Row<T>>(sql, [hash, ...params])).rows[0].body
  } catch {
    return unavailable
  }
}

export function readLineBindings(mode: RosterMode): Promise<LineBindingResult> {
  return read(mode, "SELECT hr.admin_line_bindings($1) AS body", [], unavailableList)
}

export function readLineBindingEvents(mode: RosterMode, filter: LineBindingEventFilter & { before: number | null })
  : Promise<LineBindingEventsResult> {
  return read(mode, "SELECT hr.admin_line_binding_events($1, $2::jsonb) AS body", [JSON.stringify(filter)], unavailableEvents)
}

export async function revokeLineBinding(mode: RosterMode, request: Extract<LineBindingRequest, { action: "revoke" }>)
  : Promise<LineBindingResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.admin_line_binding_revoke($1, $2::jsonb) AS body"
  const params = [hash, JSON.stringify({ bindingId: request.bindingId, reason: request.reason, note: request.note })]
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row<LineBindingResult>>(sql, params))?.body ?? unavailableRevoke

    const client = await rosterPool(mode).connect()
    try {
      await client.query("BEGIN READ WRITE")
      const { rows: [row] } = await client.query<Row<LineBindingResult>>(sql, params)
      await client.query("status" in row.body ? "ROLLBACK" : "COMMIT")
      return row.body
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  } catch {
    return unavailableRevoke
  }
}

const unavailableList = { status: 503, error: "暫時無法讀取 LINE 綁定清單，請稍後重新載入。" }
const unavailableEvents = { status: 503, error: "暫時無法讀取綁定紀錄，請稍後再試。" }
const unavailableRevoke = { status: 503, error: "無法確認是否已解除綁定，請重新載入查看目前狀態後再試。" }
