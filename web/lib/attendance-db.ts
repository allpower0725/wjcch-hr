import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { MyAttendanceResult } from "./attendance"

type Row = { body: MyAttendanceResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取打卡紀錄，請稍後再試。" }

/** The signed-in employee's own attendance for one month (YYYY-MM); the database answers 401 or 400 otherwise. */
export async function readMyAttendance(mode: RosterMode, month: string): Promise<MyAttendanceResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.my_attendance($1, $2::date) AS body"
  const params = [hash, month + "-01"]
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, params)).rows[0].body
  } catch {
    return unavailable
  }
}
