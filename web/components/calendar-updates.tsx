"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { ArrowRight, CalendarHeart, Megaphone, PartyPopper } from "lucide-react"
import { dayLabel } from "../lib/attendance"
import { calendarChangeLabels, keepUpdates, updateDates, type CalendarUpdate } from "../lib/attention-items"
import { AttentionItem, AttentionList } from "./attention-items"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"

const none: CalendarUpdate[] = []
const KeptUpdates = createContext<{ kept: CalendarUpdate[]; keep(fresh: CalendarUpdate[]): void }>({ kept: none, keep() {} })

const kinds = {
  holiday: { label: "節日", Icon: CalendarHeart },
  event: { label: "活動", Icon: PartyPopper },
  announcement: { label: "公告", Icon: Megaphone },
} as const

/**
 * Holds what changed since the calendar was last opened for as long as it stays open. Opening it marks everything as
 * seen, so only the first month shown is told about the changes.
 */
export function CalendarUpdatesKeeper({ children }: { children: ReactNode }) {
  const [kept, setKept] = useState(none)
  const keep = useCallback((fresh: CalendarUpdate[]) => setKept((current) => keepUpdates(current, fresh)), [])
  return <KeptUpdates value={useMemo(() => ({ kept, keep }), [kept, keep])}>{children}</KeptUpdates>
}

/** 上次開啟後的更新: each entry others added or changed, leading to its day: in the month shown, or in its own month. */
export function CalendarUpdates({ fresh, month, onPick }: {
  fresh: CalendarUpdate[]
  month: string
  onPick(date: string): void
}) {
  const { kept, keep } = useContext(KeptUpdates)
  useEffect(() => keep(fresh), [keep, fresh])
  return (
    <AttentionList title="上次開啟後的更新" unit="項">
      {keepUpdates(kept, fresh).map(({ entryId, kind, title, startDate, endDate, change }) => {
        const label = `查看${dayLabel(startDate)}的${title}`
        const look = <><ArrowRight size={18} aria-hidden="true" /><span>查看</span></>
        return (
          <AttentionItem key={entryId} icon={kinds[kind].Icon} title={title}
            badges={[{ label: calendarChangeLabels[change], tone: "notice" }, { label: kinds[kind].label, tone: "neutral" }]}
            meta={<time dateTime={startDate}>{updateDates({ startDate, endDate })}</time>}
            action={startDate.startsWith(`${month}-`)
              ? <Button className={buttons.basic} data-tone="neutral" aria-label={label} onClick={() => onPick(startDate)}>{look}</Button>
              : <Button className={buttons.basic} data-tone="neutral" aria-label={label}
                render={<PortalLink href={`/calendar?date=${startDate}#calendar-day`} prefetch={false} />}>{look}</Button>} />
        )
      })}
    </AttentionList>
  )
}
