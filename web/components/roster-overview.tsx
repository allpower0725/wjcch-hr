import type { CSSProperties, ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Clock3, Plus } from "lucide-react"
import {
  concurrentStaffing, dateWeekday, dayMinutes, durationLabel, dutyName, offsetDate, rangeLabel, rosterAllowanceNote, rosterDateLabel,
  rosterEntrySummary, rosterMonthHours, rosterShiftFor, segmentRanges, shortRosterDate, weekDates, workWindow,
  type MinuteRange, type RosterDays,
} from "../lib/roster-calendar"
import { validRosterDate, type RosterShiftType, type RosterSource } from "../lib/roster-draft"
import { leaveDayLabel, longLeaveLabel, longLeaveOn, onLeaveDay, workedDays, type LeaveDay, type LongLeave } from "../lib/long-leave"
import { rosterEffectLabel, type RosterViewPerson } from "../lib/roster-view"
import { rosterSourceHref, sourceLabel } from "../lib/shift-swap"
import { PortalLink } from "./loading-state"
import { ShiftTimes, WeekShift } from "./shift-chip"
import panel from "./roster-workspace.module.css"
import buttons from "./action-button.module.css"
import styles from "./roster-draft.module.css"

/** The unit's week: a table where there is room, and just the dates on narrow screens, with the day's list below. */
export function RosterWeek({ date, today, people, days, shifts, navigationPending, selectDate, ownId, longLeaves, leaveDays, cellAction,
  holidayOn }: {
  date: string
  today: string
  people: RosterViewPerson[]
  days: RosterDays
  shifts: RosterShiftType[]
  navigationPending: boolean
  selectDate(date: string): void
  /** Whose row to mark as the viewer's own, in red with 「我」. */
  ownId?: number
  longLeaves?: LongLeave[]
  /** Whose whole shift is on approved leave: marked 休假 beside the shift. */
  leaveDays?: LeaveDay[]
  /** What pressing someone's day does; without one the cell is plain text. */
  cellAction?(person: RosterViewPerson, date: string): { label: string; run(): void } | undefined
  /** The name of the holiday on a day, if it is one. */
  holidayOn?(date: string): string | undefined
}) {
  const week = weekDates(date)
  const pendingOn = (employeeId: number, day: string) => {
    const entry = days.get(employeeId)?.get(day)
    return entry !== undefined && entry.effective !== true && !longLeaveOn(longLeaves, employeeId, day)
  }
  const pendingShown = people.some((person) => week.some((day) => pendingOn(person.employeeId, day)))
  const dateButton = (day: string) => {
    const holiday = holidayOn?.(day)
    return <Button key={day} className={styles.dayLink} data-holiday={holiday ? "true" : undefined}
      aria-label={`${rosterDateLabel(day)}${holiday ? `，${holiday}放假` : ""}`} aria-pressed={day === date}
      aria-current={day === today ? "date" : undefined}
      disabled={navigationPending || !validRosterDate(day)} focusableWhenDisabled={navigationPending} onClick={() => selectDate(day)}>
      <span>{"日一二三四五六"[dateWeekday(day)]}</span>
      <span className={styles.weekDayDate}>
        {Number(day.slice(5, 7))}/<span className={styles.dateNumber}>{Number(day.slice(8))}</span>
      </span>
      {holiday && <span className={styles.holidayName}>{holiday}</span>}
    </Button>
  }
  return (
    <section aria-label="每週班表">
      <div className={styles.weekDates} role="group" aria-label="選擇查看日期">{week.map(dateButton)}</div>
      <div className={styles.weekLegend}><ShiftTimes shifts={shifts} pending={pendingShown} /></div>
      <div className={styles.tableScroll} role="region" aria-label="每週班表，可左右捲動" tabIndex={0}>
        <table className={styles.weekTable}>
          <caption className="sr-only">每週班表</caption>
          <thead><tr><th scope="col">人員</th>{week.map((day) => (
            <th scope="col" key={day} data-current={day === date}>
              {dateButton(day)}
            </th>
          ))}</tr></thead>
          <tbody>{people.map((person) => (
            <tr key={person.employeeId} data-own={person.employeeId === ownId ? "true" : undefined}>
              <th scope="row">{person.name}{person.employeeId === ownId && <span className={styles.ownTag}>我</span>}</th>
              {week.map((day) => {
                const entry = days.get(person.employeeId)?.get(day)
                const away = longLeaveOn(longLeaves, person.employeeId, day)
                const onLeave = !away && onLeaveDay(leaveDays, entry)
                const summary = away ? `${longLeaveLabel(away)}${entry ? `，已排 ${rosterEntrySummary(entry, shifts)}` : ""}`
                  : `${onLeave ? `${leaveDayLabel}，原排 ` : ""}${rosterEntrySummary(entry, shifts)}`
                const pending = pendingOn(person.employeeId, day)
                const action = cellAction?.(person, day)
                const content = <>
                  {onLeave && <span className={styles.leaveTag}>{leaveDayLabel}</span>}
                  {away ? <span className={styles.leaveTag}>{longLeaveLabel(away)}</span>
                    : entry ? <WeekShift entry={entry} shifts={shifts} pending={pending} />
                      : action ? <Plus size={18} aria-hidden="true" /> : <span className={styles.weekBlank}>未排</span>}
                  {pending && <span className="sr-only">（未生效）</span>}
                  {entry?.unit && <span className={styles.unitTag}>{entry.unit}</span>}
                  {entry?.source && <span className={styles.sourceTag}>{sourceLabel(entry.source)}</span>}
                </>
                return <td key={day} data-holiday={holidayOn?.(day) ? "true" : undefined} data-current={day === date}>{action
                  ? <Button className={styles.weekCell} data-empty={!entry && !away} disabled={navigationPending} focusableWhenDisabled
                    aria-label={`${person.name} ${rosterDateLabel(day)}，${summary}${pending ? "（未生效）" : ""}${entry?.source ? `（${sourceLabel(entry.source)}）` : ""}，${action.label}`}
                    onClick={action.run}>{content}</Button>
                  : <div className={styles.weekPlain}>{content}</div>}</td>
              })}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  )
}

/** What the month calendar's tracks mean: the viewer's own shifts, colleagues', those running over from the day before, and, where drafts show, those not yet in force; and how a holiday is marked. */
export function RosterOwnLegend({ own = true, carried = false, showEffect = false, holiday = false }: {
  own?: boolean
  carried?: boolean
  showEffect?: boolean
  holiday?: boolean
}) {
  return (
    <p className={styles.ownLegend} aria-hidden="true">
      {holiday && <span><span className={styles.holidaySwatch} data-holiday="true" />節日（放假）</span>}
      {own && <span><span className={styles.ownSwatch} data-own="true" />我的班</span>}
      <span><span className={styles.ownSwatch} />{own ? "同事的班" : "排班時段"}</span>
      {carried && <span><span className={styles.ownSwatch} data-carried={own ? "both" : "true"} />前一天的班</span>}
      {showEffect && <span><span className={styles.ownSwatch} data-effective="false" />尚未生效</span>}
    </p>
  )
}

function barStyle(range: MinuteRange, start: number, end: number): CSSProperties {
  return {
    insetInlineStart: `${(range.start - start) * 100 / (end - start)}%`,
    inlineSize: `${(range.end - range.start) * 100 / (end - start)}%`,
  }
}

export function RosterTimeTrack({ slots, start, end, showEffect = false, showCarried = false, own = false }: {
  slots: (MinuteRange & { effective?: boolean; carried?: boolean })[]
  start: number
  end: number
  showEffect?: boolean
  /** Draws work that belongs to the day before lighter. */
  showCarried?: boolean
  /** The viewer's own shifts, drawn in red and thicker. */
  own?: boolean
}) {
  return (
    <span className={styles.timeTrack} data-own={own ? "true" : undefined} aria-hidden="true">
      {slots.map((slot) => <span key={slot.start} className={styles.timeBar} style={barStyle(slot, start, end)}
        data-effective={showEffect ? String(slot.effective === true) : undefined}
        data-carried={showCarried && slot.carried ? "true" : undefined} />)}
    </span>
  )
}

/** What a time on the day's timeline still needs said: the other unit it is for, whose day it belongs to, and that it is not in force yet. */
function slotNote(unit: string | undefined, carried: boolean, pending: boolean) {
  const notes = [unit, carried && "前一天的班", pending && "尚未生效"].filter(Boolean)
  return notes.length ? `（${notes.join("，")}）` : ""
}

export function RosterDateDetails({ date, people, days, shifts, weekly, draftAvailable, personStatus, personAction,
  showEffect = false, showCarried = false, viewerId, ownId, countText, longLeaves, leaveDays, holiday }: {
  date: string
  /** The name of the holiday on this day, if it is one. */
  holiday?: string
  people: RosterViewPerson[]
  days: RosterDays
  shifts: RosterShiftType[]
  weekly: boolean
  draftAvailable: boolean
  personStatus?: (person: RosterViewPerson) => string | undefined
  personAction?: (person: RosterViewPerson) => ReactNode
  showEffect?: boolean
  /** Marks the work that belongs to the day before on the timeline. */
  showCarried?: boolean
  /** Who is looking, so a day from a 調班 or 代班 links to the case only for its people and managers. */
  viewerId?: number
  /** Whose row and timeline to mark as the viewer's own, in red with 「我」. */
  ownId?: number
  /** The count beside the title, in place of how many people have the day filled in. */
  countText?: string
  /** Approved 長假: its people are away that day, whatever their roster still says. */
  longLeaves?: LongLeave[]
  /** Whose whole shift is on approved leave: they are off that day, with the shift still listed. */
  leaveDays?: LeaveDay[]
}) {
  const start = weekly ? 21 * 60 : 0
  const end = weekly ? dayMinutes + 9 * 60 : dayMinutes
  const worked = workedDays(days, longLeaves, leaveDays)
  const lanes = people.map((person) => workWindow(worked.get(person.employeeId), date, start, end))
  const hasWork = lanes.some((slots) => slots.length)
  const ticks = weekly ? ["21:00", "00:00", "03:00", "06:00", "09:00"] : ["00:00", "06:00", "12:00", "18:00", "24:00"]
  const filled = people.filter((person) => days.get(person.employeeId)?.has(date)).length
  const due = people.filter((person) => days.get(person.employeeId)?.has(date) || !longLeaveOn(longLeaves, person.employeeId, date)).length
  return (
    <section className={`${panel.panel} ${styles.dateDetails}`} aria-labelledby="roster-date-title">
      <div className={`${styles.detailHeader} ${styles.dateHeader}`}>
        <h2 id="roster-date-title">{rosterDateLabel(date)} 班表</h2>
        <span className={panel.count}>{countText ?? (draftAvailable ? `${filled}/${due} 人已填` : `${people.length} 人`)}</span>
      </div>
      {holiday && <p className={styles.holidayLine}>
        <span className={styles.holidaySwatch} data-holiday="true" aria-hidden="true" /><strong>{holiday}</strong>放假</p>}
      <section className={styles.timeline} aria-labelledby="roster-timeline-title">
        <div className={styles.detailHeader}>
          <h3 id="roster-timeline-title">{weekly ? "夜間人力" : "當日排班時間軸"}</h3>
          {weekly && <p>{shortRosterDate(date)} 21:00–{shortRosterDate(offsetDate(date, 1))} 09:00</p>}
        </div>
        {hasWork ? <>
        <div className={styles.axis} aria-hidden="true">{ticks.map((tick) => <span key={tick}>{tick}</span>)}</div>
        {people.map((person, index) => {
          const slots = lanes[index]
          if (!slots.length) return null
          return (
            <div className={styles.timelineRow} key={person.employeeId} data-own={person.employeeId === ownId ? "true" : undefined}>
              <div><strong>{person.name}{person.employeeId === ownId && <span className={styles.ownTag}>我</span>}</strong><span>{slots.map((slot) =>
                rangeLabel(slot) + slotNote(slot.unit, showCarried && slot.carried, showEffect && !slot.effective)).join("、")}</span></div>
              <RosterTimeTrack slots={slots} start={start} end={end} showEffect={showEffect} showCarried={showCarried}
                own={person.employeeId === ownId} />
            </div>
          )
        })}
        {showEffect && <p className={styles.effectLegend} aria-hidden="true">
          <span className={styles.legendSwatch} data-effective="true" />已生效
          <span className={styles.legendSwatch} data-effective="false" />尚未生效
        </p>}
        {weekly && (
          <div className={styles.staffing}>
            <strong>同時在班</strong>
            <ul>{concurrentStaffing(lanes.map((lane) => lane.filter((slot) => !slot.unit)), start, end).map((span) =>
              <li key={span.start}><span>{rangeLabel(span)}</span><strong>{span.count} 人</strong></li>
            )}</ul>
          </div>
        )}
        </> : <p>{draftAvailable ? "沒有排定工作時段" : "正式名冊已載入，班表草稿尚未啟用"}</p>}
      </section>
      <ul className={styles.detailList}>
        {people.map((person) => {
          const entry = days.get(person.employeeId)?.get(date)
          const away = longLeaveOn(longLeaves, person.employeeId, date)
          const status = personStatus?.(person)
          const compactSummary = entry?.kind === "work" && entry.segments.length > 1
            ? `${rosterShiftFor(entry, shifts)?.code ?? entry.code} ${segmentRanges(entry.segments).map(rangeLabel).join("/")}${entry.unit ? `（${entry.unit}）` : ""}${entry.duty ? ` ＋ ${dutyName(entry.duty, shifts)}` : ""}` : undefined
          return (
            <li key={person.employeeId} data-own={person.employeeId === ownId ? "true" : undefined}>
              <div><strong>{person.name}{person.employeeId === ownId && <span className={styles.ownTag}>我</span>}</strong>{person.jobTitle && <span>{person.jobTitle}</span>}
                {status && <span>{status}</span>}</div>
              {(away || onLeaveDay(leaveDays, entry)) && <span>
                <span className={styles.leaveTag}>{away ? longLeaveLabel(away) : leaveDayLabel}</span></span>}
              {draftAvailable && (!away || entry) && (
                <span>
                  <span className={compactSummary ? styles.fullShiftSummary : undefined}>{rosterEntrySummary(entry, shifts)}</span>
                  {compactSummary && <span className={styles.compactShiftSummary} aria-hidden="true">{compactSummary}</span>}
                  {showEffect && entry && <span className={styles.effectTag} data-effective={entry.effective === true}>
                    {rosterEffectLabel(entry)}</span>}
                  {entry?.source && <span className={styles.sourceTag}>{sourceLabel(entry.source)}</span>}
                </span>
              )}
              {entry?.source && <SourceNote source={entry.source} viewerId={viewerId} />}
              {entry?.note && <p className={styles.rosterNote}>{entry.note}</p>}
              {personAction?.(person)}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function SourceNote({ source, viewerId }: { source: RosterSource; viewerId?: number }) {
  const href = viewerId === undefined ? null : rosterSourceHref(source, viewerId)
  return <p className={styles.sourceNote}>由請假/調班申請產生{href && <> · <PortalLink href={href}>查看申請</PortalLink></>}</p>
}

export function RosterMonthlyHours({ month, unitName, people, days }: {
  month: string
  unitName: string
  people: RosterViewPerson[]
  days: RosterDays
}) {
  const totals = people.map((person) => rosterMonthHours(days.get(person.employeeId), month))
  const unit = totals.reduce((sum, hours) => ({
    work: sum.work + hours.work,
    allowance: sum.allowance + hours.allowance,
  }), { work: 0, allowance: 0 })
  return (
    <Dialog presentation="auto">
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Clock3 size={17} aria-hidden="true" /><span>月結時數</span>
      </DialogTrigger>
      <DialogContent className={`${styles.dialog} ${styles.summaryDialog}`}>
        <DialogTitle className={styles.dialogTitle}>月結時數</DialogTitle>
        <DialogDescription className={styles.description}>
          {unitName} · {month} · 含尚未生效班次
        </DialogDescription>
        <table className={styles.hoursTable}>
          <thead><tr><th scope="col">人員</th><th scope="col">工作時數</th><th scope="col">加給時數</th></tr></thead>
          <tbody>{people.map((person, index) =>
            <tr key={person.employeeId}>
              <th scope="row">{person.name}</th>
              <td>{durationLabel(totals[index].work)}</td><td>{durationLabel(totals[index].allowance)}</td>
            </tr>,
          )}</tbody>
          <tfoot><tr><th scope="row">單位合計</th><td>{durationLabel(unit.work)}</td><td>{durationLabel(unit.allowance)}</td></tr></tfoot>
        </table>
        <p className={styles.description}>跨月班次按實際工作日期分月。{rosterAllowanceNote}</p>
        <DialogClose render={<Button />} className={styles.secondary}>關閉</DialogClose>
      </DialogContent>
    </Dialog>
  )
}
