import "server-only"

import { isProgressUpdate, type ProgressCard, type ProgressUpdate } from "./approval-progress"
import type { AttentionCard, AttentionItems } from "./attention-items"
import { queryCloudPilot } from "./cloud-pilot-db"
import { switchedSlugs } from "./home-attention"
import { canUseRosterDrafts, rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"

type Body<C extends AttentionCard> = { items: (AttentionItems[C] | ProgressUpdate)[] } | { status: number; error: string }

async function read<C extends AttentionCard>(mode: RosterMode, card: C): Promise<Body<C> | undefined> {
  // 補打卡, 請假/調班 and 班表編輯 follow an identity switch, as their pages and labels do.
  const switchHash = switchedSlugs.some((slug) => slug === card) ? await rosterSwitchHash(mode) : undefined
  if (switchHash) return rosterSwitchRequest<Body<C>>(mode, { action: "homeAttentionItems", card }, switchHash)
  const hash = await rosterSessionHash(mode)
  if (!hash) return
  const sql = "SELECT hr.my_attention_items($1, $2, $3) AS body"
  // The second parameter was the due day of the 班表, which the function no longer reads.
  const params = [hash, null, card]
  return (mode === "cloud-pilot" ? await queryCloudPilot<{ body: Body<C> }>(sql, params)
    : (await rosterPool(mode).query<{ body: Body<C> }>(sql, params)).rows[0])?.body
}

async function readItems<C extends AttentionCard>(mode: RosterMode, card: C) {
  if (!canUseRosterDrafts(mode)) return []
  const body = await read(mode, card).catch(() => undefined)
  return body && "items" in body && Array.isArray(body.items) ? body.items : []
}

/** What a page lists of its card: 待處理事項, 簽核進度更新 and, when there is any, the time they were read. */
export type PageAttention<C extends AttentionCard> = {
  waiting: AttentionItems[C][]
  updates: ProgressUpdate[]
  /** Opening the page has shown everything up to this time; nothing to record without it. */
  readAt?: string
}

/** 待處理事項 of 全院行事曆, which has no progress. */
export const readCalendarUpdates = (mode: RosterMode) => readItems(mode, "calendar") as Promise<AttentionItems["calendar"][]>

/** 待處理事項 and 簽核進度更新 for the page behind a home page card. The page shows without them when they cannot be read. */
export async function readPageAttention<C extends Exclude<AttentionCard, "calendar">>(mode: RosterMode, card: C): Promise<PageAttention<C>> {
  const readAt = new Date().toISOString()
  const items = await readItems(mode, card)
  // The progress of the unit rosters a manager sent comes with the 班表 items and is listed on 主管簽核.
  const updates = items.filter((item): item is ProgressUpdate => isProgressUpdate(item) && item.page === card)
  const waiting = items.filter((item): item is AttentionItems[C] => !isProgressUpdate(item))
  return { waiting, updates, ...(waiting.length + updates.length > 0 && { readAt }) }
}

/** 簽核進度更新 for 主管簽核: the unit rosters the viewer sent. */
export async function readUnitRosterProgress(mode: RosterMode): Promise<{ updates: ProgressUpdate[]; readAt?: string }> {
  const readAt = new Date().toISOString()
  const page: ProgressCard = "approvals"
  const updates = (await readItems(mode, "roster")).filter((item): item is ProgressUpdate => isProgressUpdate(item) && item.page === page)
  return { updates, ...(updates.length > 0 && { readAt }) }
}
