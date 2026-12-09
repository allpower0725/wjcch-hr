import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"
import type { PunchRosterResult } from "./punch-roster"

type Row = { body: PunchRosterResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法查核卡機名單，請稍後重新檢查。" }

/** Runs the read-only check; the database answers 401 or 403 when the signed-in person is not a system administrator. */
export async function readPunchRosterCheck(mode: RosterMode): Promise<PunchRosterResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.admin_punch_roster_check($1) AS body"
  try {
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, [hash]))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, [hash])).rows[0].body
  } catch {
    return unavailable
  }
}
