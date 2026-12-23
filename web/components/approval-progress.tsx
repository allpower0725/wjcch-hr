"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeftRight, ArrowRight, CalendarCheck, CalendarMinus, CalendarX2, ContactRound, Fingerprint, Timer, type LucideIcon } from "lucide-react"
import {
  keepProgress, progressReasonLabel, progressStatus, progressTitle, type ProgressCard, type ProgressOf, type ProgressUpdate,
} from "../lib/approval-progress"
import { useRosterIdentity } from "./admin-identity-controls"
import { AttentionItem, AttentionList } from "./attention-items"
import { AttentionSeen } from "./home-attention"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"

type Kept = { identity: string; items: ProgressUpdate[] }
const none: Kept = { identity: "", items: [] }
const KeptProgress = createContext<{ kept: Kept; keep(identity: string, fresh: ProgressUpdate[]): void }>({ kept: none, keep() {} })

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const icons: Record<ProgressOf, LucideIcon> = {
  punch_correction: Fingerprint, overtime_correction: Fingerprint, leave: CalendarMinus, shift_swap: ArrowLeftRight,
  leave_cancel: CalendarX2, overtime: Timer, profile_change: ContactRound, roster_member: CalendarCheck, roster_unit: CalendarCheck,
}

/** What was kept for the person the page is about; a change of identity starts anew. */
const itemsFor = (kept: Kept, identity: string) => kept.identity === identity ? kept.items : none.items

/**
 * Holds 簽核進度更新 for as long as the pages of one feature stay open. Opening them marks everything as seen, so going
 * back from a request, or turning the month, would otherwise find the list empty.
 */
export function ProgressKeeper({ children }: { children: ReactNode }) {
  const [kept, setKept] = useState(none)
  const keep = useCallback((identity: string, fresh: ProgressUpdate[]) => setKept((current) => {
    const before = itemsFor(current, identity)
    const items = keepProgress(before, fresh)
    return items === before && current.identity === identity ? current : { identity, items }
  }), [])
  return <KeptProgress value={useMemo(() => ({ kept, keep }), [kept, keep])}>{children}</KeptProgress>
}

/**
 * 簽核進度更新: each request the person sent that someone decided since they last opened the page, with how it stands and
 * why it came back. Showing it clears its part of the card's 關注標籤, unless an administrator is looking as them.
 */
export function ProgressUpdates({ card, fresh, readAt, action }: {
  card: ProgressCard
  fresh: ProgressUpdate[]
  readAt?: string
  /** A button for a request that is on this very page; the others lead to their own. */
  action?(update: ProgressUpdate, title: string): ReactNode
}) {
  const identity = useRosterIdentity()
  const { kept, keep } = useContext(KeptProgress)
  useEffect(() => keep(identity, fresh), [keep, identity, fresh])
  return <>
    <AttentionList title="簽核進度更新">
      {keepProgress(itemsFor(kept, identity), fresh).map((update) => {
        const { title, period } = progressTitle(update)
        return (
          <AttentionItem key={update.key} icon={icons[update.of]} title={title} badges={[progressStatus(update)]}
            meta={<>{period && <>{period} · </>}<time dateTime={update.at}>{timestamp.format(new Date(update.at))}</time>
              {update.next && <> · 下一位：{update.next}</>}</>}
            reason={update.reason} reasonLabel={progressReasonLabel(update.state)}
            action={action?.(update, title) ?? (
              <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${title}`}
                render={<PortalLink href={update.path} prefetch={false} />}>
                <ArrowRight size={18} aria-hidden="true" /><span>查看</span>
              </Button>
            )} />
        )
      })}
    </AttentionList>
    {readAt && (card === "profile" || identity === "self") && <AttentionSeen feature={card} until={readAt} />}
  </>
}
