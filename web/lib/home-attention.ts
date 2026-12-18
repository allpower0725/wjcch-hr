import { rosterWaitingTotal, type WaitingMonth } from "./roster-approval"

/**
 * 關注標籤: how much waits on the viewer behind a home page card, keyed by the card's feature code. A card without a
 * count, or with 0, shows no label.
 */
export const attentionSlugs = ["approvals"] as const
export type AttentionSlug = (typeof attentionSlugs)[number]
export type HomeAttention = Partial<Record<AttentionSlug, number>>

/** What 主管簽核's four tabs count; null for a part that could not be read. */
export type ApprovalsParts = {
  roster: WaitingMonth[] | null
  corrections: number | null
  leave: number | null
  profile: number | null
}

/**
 * 主管簽核's count: the 班表, 補打卡, 請假/調班 and 個人資料 tabs added up, as the page shows them. When any part could not be
 * read, there is no count rather than a smaller one.
 */
export function approvalsAttention({ roster, corrections, leave, profile }: ApprovalsParts): number | null {
  if (roster === null || corrections === null || leave === null || profile === null) return null
  return rosterWaitingTotal(roster) + corrections + leave + profile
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

/** What a screen reader hears after the card's title, in place of the label it does not read. */
export const attentionText = (count: number) => `，待處理 ${count} 件`
