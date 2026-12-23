import { rosterWaitingTotal, type WaitingMonth } from "./roster-approval"

/**
 * 關注標籤: how much waits on the viewer behind a home page card, keyed by the card's feature code. A card without a
 * count, or with 0, shows no label.
 */
export const attentionSlugs = [
  "approvals", "profile", "corrections", "leave", "overtime", "roster", "calendar", "admin/punch-roster", "admin/email-log",
] as const
export type AttentionSlug = (typeof attentionSlugs)[number]
export type HomeAttention = Partial<Record<AttentionSlug, number>>

/** The cards an administrator's identity switch counts for the person switched to; the rest follow the actual sign-in. */
export const switchedSlugs = ["corrections", "leave", "overtime", "roster"] as const satisfies readonly AttentionSlug[]

/** What 主管簽核's five tabs count; null for a part that could not be read. */
export type ApprovalsParts = {
  roster: WaitingMonth[] | null
  corrections: number | null
  leave: number | null
  overtime: number | null
  profile: number | null
}

/**
 * 主管簽核's count: the 班表, 補打卡, 請假/調班, 加班 and 個人資料 tabs added up, as the page shows them. When any part could
 * not be read, there is no count rather than a smaller one.
 */
export function approvalsAttention({ roster, corrections, leave, overtime, profile }: ApprovalsParts): number | null {
  if (roster === null || corrections === null || leave === null || overtime === null || profile === null) return null
  return rosterWaitingTotal(roster) + corrections + leave + overtime + profile
}

/** The counts as the server sent them: only known cards with a whole, non-negative number. */
export function parseHomeAttention(value: unknown): HomeAttention {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const attention: HomeAttention = {}
  for (const slug of attentionSlugs) {
    const count = (value as Record<string, unknown>)[slug]
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) attention[slug] = count
  }
  return attention
}

/** Only the cards an identity switch counts, from what the switch answered. */
export function pickSwitched(attention: HomeAttention): HomeAttention {
  return Object.fromEntries(switchedSlugs.flatMap((slug) => attention[slug] === undefined ? [] : [[slug, attention[slug]]]))
}

/**
 * What a screen reader hears after the card's title, in place of the label it does not read. 全院行事曆 counts what
 * changed rather than what waits.
 */
export const attentionText = (count: number, slug?: AttentionSlug) =>
  slug === "calendar" ? `，有 ${count} 項更新` : `，待處理 ${count} 件`
