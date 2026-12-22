import "server-only"

import type { AttentionCard, AttentionItems } from "./attention-items"
import { queryCloudPilot } from "./cloud-pilot-db"
import { switchedSlugs } from "./home-attention"
import { canUseRosterDrafts, rosterPool, rosterSessionHash, rosterSwitchHash, rosterSwitchRequest, type RosterMode } from "./roster-db"

type Body<C extends AttentionCard> = { items: AttentionItems[C][] } | { status: number; error: string }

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

/** 待處理事項 for the page behind a home page card. The page shows without them when they cannot be read. */
export async function readAttentionItems<C extends AttentionCard>(mode: RosterMode, card: C): Promise<AttentionItems[C][]> {
  if (!canUseRosterDrafts(mode)) return []
  const body = await read(mode, card).catch(() => undefined)
  return body && "items" in body && Array.isArray(body.items) ? body.items : []
}
