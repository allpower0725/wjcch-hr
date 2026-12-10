import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"
import type { MyAttendance, MyAttendanceResult } from "./attendance"

type Row = { body: MyAttendanceResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取打卡紀錄，請稍後再試。" }

/**
 * One month (YYYY-MM) of the signed-in employee's attendance, or of the person a system administrator has switched to.
 * The database answers 401 or 400 otherwise, and 403 or 409 when the switch no longer holds.
 */
export async function readMyAttendance(mode: RosterMode, month: string): Promise<MyAttendanceResult> {
  try {
    const switchHash = await rosterSwitchHash(mode)
    if (switchHash) return await rosterSwitchRequest<MyAttendance>(mode, { action: "attendance", month }, switchHash)
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    const sql = "SELECT hr.my_attendance($1, $2::date) AS body"
    const params = [hash, month + "-01"]
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, params)).rows[0].body
  } catch {
    return unavailable
  }
}
