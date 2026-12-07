import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { AccessRequest, AccessResult } from "./feature-access"

type Row = { body: AccessResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailableList = { status: 503, error: "暫時無法讀取功能使用授權，請稍後重新載入。" }
const unavailableChange = { status: 503, error: "無法確認授權是否已變更，請重新載入查看目前狀態後再試。" }

export async function readFeatureAccess(mode: RosterMode): Promise<AccessResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.admin_access_features($1) AS body"
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, [hash]))?.body ?? unavailableList
    return (await rosterPool(mode).query<Row>(sql, [hash])).rows[0].body
  } catch {
    return unavailableList
  }
}

export async function changeFeatureAccess(mode: RosterMode, request: AccessRequest): Promise<AccessResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.admin_access_feature_change($1, $2::jsonb) AS body"
  const params = [hash, JSON.stringify(request)]
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailableChange

    // The local pool opens read-only sessions, so writes ask for a read-write transaction.
    const client = await rosterPool(mode).connect()
    try {
      await client.query("BEGIN READ WRITE")
      const { rows: [row] } = await client.query<Row>(sql, params)
      await client.query("status" in row.body ? "ROLLBACK" : "COMMIT")
      return row.body
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  } catch {
    return unavailableChange
  }
}
