"use client"

import { Fragment, useEffect, useRef, useState, useTransition, type KeyboardEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarHeading, CalendarNext, CalendarPrevious, CalendarWeekday, CalendarWeekdays,
  CalendarWeeks } from "@ui-sdk/react/calendar"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react"
import { clampPeriod, offsetPeriod, periodBounds, periodSteps, periodText, pickerColumns, pickerKey, pickerPage,
  type PeriodUnit } from "../lib/period"
import { LoadingFeedback } from "./loading-state"
import styles from "./period-nav.module.css"

type Step = { label: string; disabled?: boolean; go(): void }
type Range = { value: string; today: string; min: string; max: string; select(value: string): void }

export const monthOrWeek = [["month", "月"], ["week", "週"]] as const
export const dayOrMonth = [["day", "日"], ["month", "月"]] as const

// A page that opens by address starts anew for each month, so the control pressed last takes the focus back there.
let pressed: { nav: string; part: string; at: number } | undefined

/** 2026年12月 breaks after 年 and 月 only, where enlarged text leaves it no room on one line. */
const breakable = (name: string) => name.match(/\d+\D/g)?.map((part) => <Fragment key={part}>{part}<wbr /></Fragment>)

/**
 * The period a page shows, in one frame: back, the period to pick another from, forward, and the views where several are
 * offered. Every year, month and day a page turns by goes through here, so all of them look and work alike.
 */
export function PeriodNav({ label, unit = "month", value, today, min = periodBounds[unit].min, max = periodBounds[unit].max, detail,
  previous, next, waiting = 0, pending = false, select, href, view, views, viewLabel, changeView, className }: {
  label: string
  /** What the arrows turn and the picker offers. */
  unit?: PeriodUnit
  value: string
  today: string
  min?: string
  max?: string
  /** What of the period is shown, as the dates of a week. */
  detail?: ReactNode
  /** Steps other than one unit, as a week within the month. */
  previous?: Step
  next?: Step
  /** Items waiting in the period before, counted on its arrow. */
  waiting?: number
  pending?: boolean
  view?: string
  views?: readonly (readonly [value: string, label: string])[]
  viewLabel?: string
  changeView?(view: string | null): void
  className?: string
} & ({ select(value: string): void; href?: undefined } | { /** The address of another period. */ href(value: string): string; select?: undefined })) {
  const router = useRouter()
  const root = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [navigating, startNavigation] = useTransition()
  const busy = pending || navigating
  const words = periodSteps[unit]
  const text = periodText(unit, value)
  const beside = detail ?? text.detail

  useEffect(() => {
    if (pressed?.nav !== label) return
    const { part, at } = pressed
    pressed = undefined
    if (performance.now() - at > 15000 || (document.activeElement && document.activeElement !== document.body)) return
    const button = (name: string) => root.current?.querySelector<HTMLButtonElement>(`[data-part="${name}"]:not(:disabled)`)
    const target = button(part) ?? button("pick")
    target?.focus({ preventScroll: true })
  }, [label])

  function turn(target: string, part: string) {
    pressed = { nav: label, part, at: performance.now() }
    if (!href) return select(target)
    startNavigation(() => router.push(href(target), { scroll: false }))
  }

  function step(part: "previous" | "next", Icon: typeof ChevronLeft): ReactNode {
    const own = part === "previous" ? previous : next
    const target = offsetPeriod(unit, value, part === "previous" ? -1 : 1)
    const { label: name, disabled, go }: Step = own
      ?? { label: words[part], disabled: target < min || target > max, go: () => turn(target, part) }
    const count = part === "previous" && !disabled ? waiting : 0
    return (
      <Button className={styles.arrow} data-part={part} aria-label={count ? `${name} ${count} 件待處理` : name}
        disabled={busy || disabled} focusableWhenDisabled={busy} onClick={go}>
        <Icon size={20} aria-hidden="true" />{count > 0 && <span className={styles.count}>{count}</span>}
      </Button>
    )
  }

  const range: Range = { value, today, min, max, select: (target) => {
    setOpen(false)
    if (target !== value) turn(target, "pick")
  } }
  return (
    <div ref={root} className={`${styles.frame} ${className ?? ""}`} role="group" aria-label={label}>
      {href && <LoadingFeedback message={navigating ? "載入中，請稍候…" : undefined} />}
      <div className={styles.steps}>
        {step("previous", ChevronLeft)}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger render={<Button />} className={styles.label} data-part="pick" disabled={busy} focusableWhenDisabled>
            <span className={styles.period} aria-live="polite"><strong>{breakable(text.name)}</strong>{beside && <span>{beside}</span>}</span>
            <span className="sr-only">，{words.pick}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent className={styles.picker} data-unit={unit} sideOffset={6} collisionPadding={12}
            initialFocus={unit === "day" ? "[data-selected]" : '[data-cell][tabindex="0"]'}>
            {unit === "day" ? <DayPicker {...range} /> : <PeriodPicker {...range} unit={unit} />}
          </PopoverContent>
        </Popover>
        {step("next", ChevronRight)}
      </div>
      {view && views && changeView && <SegmentedControl className={styles.views} aria-label={viewLabel} value={view}
        onValueChange={changeView}>
        {views.map(([key, name]) => <SegmentedControlItem key={key} value={key}>{name}</SegmentedControlItem>)}
      </SegmentedControl>}
    </div>
  )
}

/** Twelve months or years at a time. The arrow keys move between them, on into the next twelve. */
function PeriodPicker({ unit, value, today, min, max, select }: Range & { unit: "year" | "month" }) {
  const [cursor, setCursor] = useState(() => clampPeriod(value, min, max))
  const grid = useRef<HTMLDivElement>(null)
  const page = pickerPage(unit, cursor, min, max)
  const now = today.slice(0, unit === "year" ? 4 : 7)
  const turn = (offset: number) => setCursor(clampPeriod(offsetPeriod(unit, cursor, offset), min, max))
  const words = unit === "month" ? periodSteps.year : { previous: "較早的年份", next: "較晚的年份" }

  function move(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const target = pickerKey(unit, cursor, event.key, min, max)
    if (!target) return
    event.preventDefault()
    flushSync(() => setCursor(target))
    grid.current?.querySelector<HTMLElement>(`[data-cell="${target}"]`)?.focus()
  }

  const rows = Array.from({ length: Math.ceil(page.cells.length / pickerColumns) }, (_, row) =>
    page.cells.slice(row * pickerColumns, (row + 1) * pickerColumns))
  return <>
    <div className={styles.head}>
      <Button aria-label={words.previous} disabled={!page.previous} onClick={() => turn(-12)}>
        <ChevronLeft size={20} aria-hidden="true" /></Button>
      <PopoverTitle aria-live="polite">{page.title}</PopoverTitle>
      <Button aria-label={words.next} disabled={!page.next} onClick={() => turn(12)}>
        <ChevronRight size={20} aria-hidden="true" /></Button>
    </div>
    <div ref={grid} className={styles.cells} role="grid" aria-label={page.title} onKeyDown={move}>
      {rows.map((row) => (
        <div key={row[0]} role="row">
          {row.map((cell) => (
            <div key={cell} role="gridcell" aria-selected={cell === value}>
              <Button data-cell={cell} tabIndex={cell === cursor ? 0 : -1} disabled={cell < min || cell > max}
                aria-current={cell === value ? "true" : undefined} data-today={cell === now ? "" : undefined}
                onClick={() => select(cell)}>{unit === "year" ? `${cell}年` : `${Number(cell.slice(5))}月`}</Button>
            </div>
          ))}
        </div>
      ))}
    </div>
  </>
}

/** One month of days, turned within the dates that can be opened. */
function DayPicker({ value, today, min, max, select }: Range) {
  return (
    <Calendar className={styles.calendar} mode="single" value={value} today={today} min={min} max={max} locale="zh-TW"
      weekdayFormat="narrow" fixedWeeks showOutsideDays={false} onValueChange={(day) => { if (typeof day === "string") select(day) }}>
      <PopoverTitle className="sr-only">{periodSteps.day.pick}</PopoverTitle>
      <div className={styles.head}>
        <CalendarPrevious aria-label={periodSteps.month.previous}><ChevronLeft size={20} aria-hidden="true" /></CalendarPrevious>
        <CalendarHeading>{({ month }) => breakable(periodText("month", month).name)}</CalendarHeading>
        <CalendarNext aria-label={periodSteps.month.next}><ChevronRight size={20} aria-hidden="true" /></CalendarNext>
      </div>
      <CalendarGrid className={styles.days}>
        <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
        <CalendarWeeks>{(cell) => <CalendarDay value={cell.date}>{Number(cell.date.slice(8))}</CalendarDay>}</CalendarWeeks>
      </CalendarGrid>
    </Calendar>
  )
}
