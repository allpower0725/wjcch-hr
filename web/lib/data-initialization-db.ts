import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { InitializationCounts, InitializationResult } from "./data-initialization"

export async function dataInitialization(mode: RosterMode, expected?: InitializationCounts): Promise<InitializationResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return { status: 401, error: "請重新登入。" }

  const sql = "SELECT hr.admin_initialize_roster($1, $2::jsonb) AS body"
  const params = [hash, expected ? JSON.stringify(expected) : null]
  const unavailable = { status: 503, error: "暫時無法取得初始化結果，請重新載入確認目前的筆數。" }
  try {
    if (mode === "cloud-pilot") {
      return (await queryCloudPilot<{ body: InitializationResult }>(sql, params))?.body ?? unavailable
    }

    const pool = rosterPool(mode)
    if (!expected) return (await pool.query<{ body: InitializationResult }>(sql, params)).rows[0].body

    const client = await pool.connect()
    try {
      await client.query("BEGIN READ WRITE")
      const { rows: [row] } = await client.query<{ body: InitializationResult }>(sql, params)
      await client.query("COMMIT")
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
