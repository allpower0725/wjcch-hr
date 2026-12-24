"use client"

import { useState, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react"
import type { RosterView } from "../lib/roster-calendar"
import { validRosterMonth } from "../lib/roster-draft"
import styles from "./period-nav.module.css"

type Step = { label: string; disabled?: boolean; go(): void }
const yearMonth = (year: number, month: number) => `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`

/** The period a roster shows, in one frame: back, the month to pick another from, forward, and 月／週 where both are offered. */
export function PeriodNav({ label, month, today, detail, previous, next, pending, selectMonth, view, changeView, className }: {
  label: string
  month: string
  today: string
  /** What of the month is shown, as the dates of a week. */
  detail?: ReactNode
  previous: Step
  next: Step
  pending?: boolean
  selectMonth(month: string): void
  view?: RosterView
  changeView?(view: string | null): void
  className?: string
}) {
  const shown = Number(month.slice(0, 4))
  const [year, setYear] = useState(shown)
  const arrow = (step: Step, Icon: typeof ChevronLeft) => (
    <Button className={styles.arrow} aria-label={step.label} disabled={pending || step.disabled} focusableWhenDisabled={pending}
      onClick={step.go}><Icon size={20} aria-hidden="true" /></Button>
  )
  return (
    <div className={`${styles.frame} ${className ?? ""}`} role="group" aria-label={label}>
      <div className={styles.steps}>
        {arrow(previous, ChevronLeft)}
        <Popover onOpenChange={(open) => { if (open) setYear(shown) }}>
          <PopoverTrigger render={<Button />} className={styles.label} disabled={pending} focusableWhenDisabled>
            <span className={styles.period} aria-live="polite"><strong>{shown}年{Number(month.slice(5))}月</strong>{detail && <span>{detail}</span>}</span>
            <span className="sr-only">，選擇月份</span>
            <ChevronDown size={18} aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent className={styles.picker} sideOffset={6} collisionPadding={12} initialFocus="[data-shown]">
            <div className={styles.year}>
              <Button aria-label="前一年" disabled={!validRosterMonth(yearMonth(year - 1, 1))} onClick={() => setYear(year - 1)}>
                <ChevronLeft size={20} aria-hidden="true" /></Button>
              <PopoverTitle aria-live="polite">{year}年</PopoverTitle>
              <Button aria-label="後一年" disabled={!validRosterMonth(yearMonth(year + 1, 1))} onClick={() => setYear(year + 1)}>
                <ChevronRight size={20} aria-hidden="true" /></Button>
            </div>
            <div className={styles.months}>
              {Array.from({ length: 12 }, (_, index) => {
                const value = yearMonth(year, index + 1)
                return <PopoverClose key={index} data-shown={index + 1 === Number(month.slice(5)) ? "" : undefined}
                  aria-current={value === month ? "true" : undefined} data-today={value === today.slice(0, 7) ? "" : undefined}
                  onClick={() => { if (value !== month) selectMonth(value) }}>{index + 1}月</PopoverClose>
              })}
            </div>
          </PopoverContent>
        </Popover>
        {arrow(next, ChevronRight)}
      </div>
      {view && changeView && <SegmentedControl className={styles.views} aria-label="行事曆期間" value={view} onValueChange={changeView}>
        <SegmentedControlItem value="month">月</SegmentedControlItem>
        <SegmentedControlItem value="week">週</SegmentedControlItem>
      </SegmentedControl>}
    </div>
  )
}
