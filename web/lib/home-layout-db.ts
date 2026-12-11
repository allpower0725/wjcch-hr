import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { parseHomeLayout, type HomeLayout, type HomeSection } from "./home-layout"
import { rosterPool, rosterSessionHash, type RosterMode } from "./roster-db"

type ReadRow = { body: { layout?: unknown } }
type SaveRow = { body: HomeLayoutSaveResult }
export type HomeLayoutSaveResult = { saved: true } | { status: number; error: string }
const signedOut = { status: 401, error: "請重新登入。" }

/**
 * The signed-in person's saved order of the home page cards. It follows the actual sign-in, never an identity switch.
 * Any failure falls back to the default order, since the order only changes how the page looks.
 */
export async function readHomeLayout(mode: RosterMode): Promise<HomeLayout> {
  try {
    const hash = await rosterSessionHash(mode)
    if (!hash) return {}
    const sql = "SELECT hr.my_home_layout($1) AS body"
    const row = mode === "cloud-pilot" ? await queryCloudPilot<ReadRow>(sql, [hash])
      : (await rosterPool(mode).query<ReadRow>(sql, [hash])).rows[0]
    return parseHomeLayout(row?.body.layout)
  } catch {
    return {}
  }
}

/** Saves one section's order for the person signed in. A failure to reach the database is left to the caller. */
export async function saveHomeLayout(mode: RosterMode, section: HomeSection, slugs: string[]): Promise<HomeLayoutSaveResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.my_home_layout_save($1, $2, $3::text[]) AS body"
  const params = [hash, section, slugs]
  if (mode === "cloud-pilot") return (await queryCloudPilot<SaveRow>(sql, params))?.body ?? signedOut

  // The local pool opens read-only sessions, so writes ask for a read-write transaction.
  const db = await rosterPool(mode).connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<SaveRow>(sql, params)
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
