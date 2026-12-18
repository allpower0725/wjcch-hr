import "server-only"

import { approvalsAttention, type HomeAttention } from "./home-attention"
import { approvalCases } from "./punch-correction-db"
import type { ReviewIndex } from "./roster-approval"
import { rosterApproval } from "./roster-approval-db"
import { offsetMonth } from "./roster-calendar"
import type { RosterMode } from "./roster-db"
import { taipeiDate } from "./roster-draft"

type Inbox = { waiting: unknown[] }

/** How many cases of a kind wait on the viewer, as 主管簽核's tab counts them; null when they cannot be read. */
async function waiting(mode: RosterMode, type: "punch_correction" | "leave" | "profile_change") {
  const inbox = await approvalCases<Inbox>(mode, { action: "approvalInbox", type }).catch(() => null)
  return inbox && !("error" in inbox) && Array.isArray(inbox.waiting) ? inbox.waiting.length : null
}

/**
 * 關注標籤 for the home page cards, read the way 主管簽核 reads its tabs, so the label matches what the page shows. It
 * follows an identity switch as 主管簽核 does. A card is left out when the viewer cannot open it or any part fails.
 */
export async function readHomeAttention(mode: RosterMode, employeeNo: string): Promise<HomeAttention> {
  // The roster months waiting come with any month's list; the page opens on next month when none is asked for.
  const month = offsetMonth(taipeiDate().slice(0, 7), 1)
  const [index, corrections, leave, profile] = await Promise.all([
    rosterApproval<ReviewIndex>(mode, { action: "reviewUnits", month }, employeeNo).catch(() => null),
    waiting(mode, "punch_correction"),
    waiting(mode, "leave"),
    waiting(mode, "profile_change"),
  ])
  if (!index || "error" in index || !index.canOpen) return {}
  const approvals = approvalsAttention({ roster: index.waitingMonths, corrections, leave, profile })
  return approvals === null ? {} : { approvals }
}
