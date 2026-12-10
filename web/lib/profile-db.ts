import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import type { MyProfileResult } from "./profile"
import type { ProfileFailure, ProfilePost } from "./profile-change"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"

type Row = { body: MyProfileResult }
const signedOut = { status: 401, error: "請重新登入。" }
const unavailable = { status: 503, error: "暫時無法讀取您的資料，請稍後再試。" }

/**
 * The signed-in person's own record. It follows the actual sign-in, not an administrator's identity switch: the page
 * shows personal data, which stays with whoever is signed in.
 */
export async function readMyProfile(mode: RosterMode): Promise<MyProfileResult> {
  try {
    const hash = await rosterSessionHash(mode)
    if (!hash) return signedOut
    const sql = "SELECT hr.my_profile($1) AS body"
    if (mode === "cloud-pilot") return (await queryCloudPilot<Row>(sql, [hash]))?.body ?? unavailable
    return (await rosterPool(mode).query<Row>(sql, [hash])).rows[0].body
  } catch {
    return unavailable
  }
}

type ChangeRow = { body: ProfileChangeResult }
export type ProfileChangeResult = { caseId: string; effective: boolean } | ProfileFailure

/**
 * Sends or withdraws one of the signed-in person's own 我的資料 requests. Like the page, it follows the actual sign-in,
 * never an identity switch. A failure to reach the database is left to the caller, which cannot tell whether it was saved.
 */
export async function changeMyProfile(mode: RosterMode, post: ProfilePost): Promise<ProfileChangeResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.my_profile_change($1, $2::jsonb) AS body"
  const params = [hash, JSON.stringify(post)]
  if (mode === "cloud-pilot") return (await queryCloudPilot<ChangeRow>(sql, params))?.body ?? signedOut

  // The local pool opens read-only sessions, so writes ask for a read-write transaction.
  const db = await rosterPool(mode).connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<ChangeRow>(sql, params)
    const body = row?.body ?? signedOut
    await db.query("error" in body ? "ROLLBACK" : "COMMIT")
    return body
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    db.release()
  }
}
