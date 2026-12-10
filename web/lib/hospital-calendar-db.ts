import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { CalendarRequest, CalendarResult } from "./hospital-calendar"
import { nationalHolidays } from "./national-holidays"

type Row = { body: CalendarResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailableRead = { status: 503, error: "暫時無法讀取全院行事曆，請稍後再試。" }
const unavailableChange = { status: 503, error: "無法確認行事曆是否已儲存，請重新載入查看目前內容後再試。" }

/**
 * One month (YYYY-MM) of the hospital calendar for whoever is signed in. It follows the actual sign-in, not an
 * administrator's identity switch: the calendar is the same for everyone, and only the right to edit differs.
 */
export async function readCalendar(mode: RosterMode, month: string): Promise<CalendarResult> {
  try {
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    const sql = "SELECT hr.calendar_overview($1, $2::date) AS body"
    const params = [hash, month + "-01"]
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailableRead
    return (await rosterPool(mode).query<Row>(sql, params)).rows[0].body
  } catch {
    return unavailableRead
  }
}

/** Saves, deletes or imports holidays; the database checks the sign-in and the right to edit again. */
export async function changeCalendar(mode: RosterMode, request: Exclude<CalendarRequest, { action: "read" }>):
  Promise<CalendarResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const body = request.action === "importHolidays" ? { ...request, items: nationalHolidays(request.year) } : request
  const sql = "SELECT hr.calendar_change($1, $2::jsonb) AS body"
  const params = [hash, JSON.stringify(body)]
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
