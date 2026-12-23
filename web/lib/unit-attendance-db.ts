import "server-only"

import type { AttendanceFailure } from "./attendance"
import { queryCloudPilot } from "./cloud-pilot-db"
import { rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"
import type { UnitAttendance, UnitPersonAttendance } from "./unit-attendance"

const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取單位出勤，請稍後再試。" }

type Request = { view: "access" } | { view: "day"; date: string; unitId: number | null }
  | { view: "month"; month: string; unitId: number | null }
  | { view: "person"; employeeId: number; month: string }

/** Reads for the signed-in person, or by the access and units of the person a system administrator has switched to. */
async function read<T>(mode: RosterMode, request: Request): Promise<T | AttendanceFailure> {
  try {
    const switchHash = await rosterSwitchHash(mode)
    if (switchHash) return await rosterSwitchRequest<T>(mode, { action: "unitAttendance", ...request }, switchHash)
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    type Row = { body: T | AttendanceFailure }
    const sql = "SELECT hr.my_unit_attendance($1, $2::jsonb) AS body"
    const params = [hash, JSON.stringify(request)]
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, params))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, params)).rows[0].body
  } catch {
    return unavailable
  }
}

/** Whether 單位出勤 shows on the home page. */
export async function canOpenUnitAttendance(mode: RosterMode) {
  const access = await read<{ allowed: boolean }>(mode, { view: "access" })
  return "allowed" in access && access.allowed === true
}

/** One day of everyone in the scope, or in one of its units with those below it. 404 for any other unit. */
export const readUnitDay = (mode: RosterMode, day: { date: string; unitId: number | null }) =>
  read<UnitAttendance>(mode, { view: "day", ...day })

/** One month of the same people. */
export const readUnitMonth = (mode: RosterMode, month: { month: string; unitId: number | null }) =>
  read<UnitAttendance>(mode, { view: "month", ...month })

/** One month of someone in the scope, as 打卡紀錄 shows it to them. 404 for anyone else. */
export const readUnitPerson = (mode: RosterMode, person: { employeeId: number; month: string }) =>
  read<UnitPersonAttendance>(mode, { view: "person", ...person })
