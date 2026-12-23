import "server-only"

import { queryCloudPilot } from "./cloud-pilot-db"
import { approvalsAttention, parseHomeAttention, pickSwitched, type HomeAttention } from "./home-attention"
import { approvalCases } from "./punch-correction-db"
import type { ReviewIndex } from "./roster-approval"
import { rosterApproval } from "./roster-approval-db"
import { offsetMonth } from "./roster-calendar"
import { rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"
import { taipeiDate } from "./roster-draft"

type Inbox = { waiting: unknown[] }
type Row = { body: unknown }
export type CalendarSeenResult = { seen: true } | { status: number; error: string }
const signedOut = { status: 401, error: "請重新登入。" }

/** How many cases of a kind wait on the viewer, as 主管簽核's tab counts them; null when they cannot be read. */
async function waiting(mode: RosterMode, type: "punch_correction" | "leave" | "overtime" | "profile_change") {
  const inbox = await approvalCases<Inbox>(mode, { action: "approvalInbox", type }).catch(() => null)
  return inbox && !("error" in inbox) && Array.isArray(inbox.waiting) ? inbox.waiting.length : null
}

/**
 * 主管簽核's count, read the way the page reads its tabs so the label matches what it shows, and following an identity
 * switch as the page does. Nothing when the viewer cannot open it or any part fails.
 */
async function approvals(mode: RosterMode, employeeNo: string): Promise<HomeAttention> {
  // The roster months waiting come with any month's list; the page opens on next month when none is asked for.
  const month = offsetMonth(taipeiDate().slice(0, 7), 1)
  const [index, corrections, leave, overtime, profile] = await Promise.all([
    rosterApproval<ReviewIndex>(mode, { action: "reviewUnits", month }, employeeNo).catch(() => null),
    waiting(mode, "punch_correction"),
    waiting(mode, "leave"),
    waiting(mode, "overtime"),
    waiting(mode, "profile_change"),
  ])
  if (!index || "error" in index || !index.canOpen) return {}
  const count = approvalsAttention({ roster: index.waitingMonths, corrections, leave, overtime, profile })
  return count === null ? {} : { approvals: count }
}

/**
 * The other cards' counts for the actual sign-in, in one query. Without personal, 補打卡, 請假/調班, 加班申請 and
 * 班表編輯 are left to the identity switch.
 */
async function signedIn(mode: RosterMode, personal: boolean): Promise<HomeAttention> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return {}
  const sql = "SELECT hr.my_home_attention($1, $2, $3) AS body"
  // The second parameter was the due day of the 班表, which the function no longer reads.
  const params = [hash, null, personal]
  const row = mode === "cloud-pilot" ? await queryCloudPilot<Row>(sql, params)
    : (await rosterPool(mode).query<Row>(sql, params)).rows[0]
  return parseHomeAttention(row?.body)
}

/** The switched person's 補打卡, 請假/調班, 加班申請 and 班表編輯; nothing once the switch has ended. */
async function switched(mode: RosterMode, switchHash: Buffer): Promise<HomeAttention> {
  return pickSwitched(parseHomeAttention(await rosterSwitchRequest<unknown>(mode, { action: "homeAttention" }, switchHash)))
}

/**
 * 關注標籤 for the home page cards. 補打卡, 請假/調班, 加班申請, 班表編輯 and 主管簽核 follow an identity switch as their pages do;
 * 個人資料, 全院行事曆 and the administrator cards follow the actual sign-in. A card is left out when its part fails.
 */
export async function readHomeAttention(mode: RosterMode, employeeNo: string): Promise<HomeAttention> {
  const switchHash = await rosterSwitchHash(mode)
  const [own, person, manager] = await Promise.all([
    signedIn(mode, !switchHash).catch(() => ({})),
    switchHash ? switched(mode, switchHash).catch(() => ({})) : {},
    approvals(mode, employeeNo).catch(() => ({})),
  ])
  return { ...own, ...person, ...manager }
}

/** Records that the actual sign-in opened 全院行事曆, so its label counts only what changes after. */
export async function markCalendarSeen(mode: RosterMode): Promise<CalendarSeenResult> {
  const hash = await rosterSessionHash(mode)
  if (!hash) return signedOut
  const sql = "SELECT hr.my_calendar_seen($1) AS body"
  if (mode === "cloud-pilot") return (await queryCloudPilot<{ body: CalendarSeenResult }>(sql, [hash]))?.body ?? signedOut

  // The local pool opens read-only sessions, so writes ask for a read-write transaction.
  const db = await rosterPool(mode).connect()
  try {
    await db.query("BEGIN READ WRITE")
    const { rows: [row] } = await db.query<{ body: CalendarSeenResult }>(sql, [hash])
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
