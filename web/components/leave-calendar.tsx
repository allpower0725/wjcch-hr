"use client"

import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { ChevronLeft, ChevronRight, CircleAlert } from "lucide-react"
import type { LeaveUnitCalendar } from "../lib/leave-calendar-db"
import { dateWeekday, dayMinutes, groupRosterDays, offsetMonth, rosterDateLabel, workWindow } from "../lib/roster-calendar"
import { longLeaveOn, workedDays } from "../lib/long-leave"
import { validRosterMonth } from "../lib/roster-draft"
import { ownDayLabel, ownFirst, workingCount } from "../lib/roster-view"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback } from "./loading-state"
import { RosterDateDetails, RosterOwnLegend, RosterTimeTrack } from "./roster-overview"
import panel from "./roster-workspace.module.css"
import roster from "./roster-draft.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-calendar.module.css"

/**
 * The unit calendar of 請假/調班: the viewer's unit on its effective rosters for the month, the viewer's own shifts first
 * and in red, and the chosen day in detail. The month field turns the whole page, 我的申請 included, to another month.
 */
export function LeaveCalendar({ month, today, firstMonth, lastMonth, unit, date, onDate }: {
  month: string
  today: string
  firstMonth: string
  lastMonth: string
  unit?: LeaveUnitCalendar
  date: string
  onDate(date: string): void
}) {
  const router = useRouter()
  const [pending, startNavigation] = useTransition()
  const [monthInput, setMonthInput] = useState(month)
  const [monthIssue, setMonthIssue] = useState("")
  const viewerId = unit?.viewerId
  const grouped = useMemo(() => groupRosterDays(unit?.days ?? []), [unit])
  // Who works each day: 長假 takes its people's shifts out.
  const worked = useMemo(() => workedDays(grouped, unit?.longLeaves), [grouped, unit])
  // The viewer comes first, in the day's tracks and in its list.
  const people = useMemo(() => ownFirst(unit?.people ?? [], viewerId), [unit, viewerId])
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)

  function changeMonth(target: string) {
    if (pending) return
    if (!validRosterMonth(target) || target < firstMonth || target > lastMonth) {
      setMonthIssue(`請選擇 ${firstMonth} 到 ${lastMonth} 之間的月份。`)
      return
    }
    setMonthIssue("")
    if (target !== month) startNavigation(() => router.push(`/leave?month=${target}`, { scroll: false }))
  }

  return (
    <div className={`${roster.surface} ${styles.surface}`} data-view="month" aria-busy={pending}>
      <LoadingFeedback message={pending ? "正在載入請假/調班…" : undefined} />
      <section className={`${panel.panel} ${styles.panel}`} aria-labelledby="leave-calendar-title">
        <div className={styles.header}>
          <h2 id="leave-calendar-title" className={look.title}>單位班表</h2>
          {unit && <span className={panel.count}>{unit.unitName}</span>}
          <Field className={`${roster.monthField} ${styles.monthField}`}>
            <FieldLabel className="sr-only">月份</FieldLabel>
            <div className={roster.monthNav}>
              <Button className={roster.navButton} aria-label="上個月" disabled={pending || previous < firstMonth}
                focusableWhenDisabled={pending} onClick={() => changeMonth(previous)}>
                <ChevronLeft size={20} aria-hidden="true" />
              </Button>
              <Input className={roster.monthInput} type="month" name="month" min={firstMonth} max={lastMonth}
                value={monthInput} readOnly={pending} placeholder="YYYY-MM" aria-invalid={Boolean(monthIssue)}
                aria-describedby={monthIssue ? "leave-month-error" : undefined}
                onChange={(event) => {
                  const input = event.currentTarget
                  setMonthInput(input.value)
                  if (input.type === "month" && validRosterMonth(input.value)) changeMonth(input.value)
                }}
                onBlur={(event) => {
                  const input = event.currentTarget
                  if ((input.type === "text" && input.value !== month) || !validRosterMonth(input.value)) changeMonth(input.value)
                }}
                onKeyDown={(event) => { if (event.key === "Enter" && event.currentTarget.type === "text") changeMonth(event.currentTarget.value) }} />
              <Button className={roster.navButton} aria-label="下個月" disabled={pending || next > lastMonth}
                focusableWhenDisabled={pending} onClick={() => changeMonth(next)}>
                <ChevronRight size={20} aria-hidden="true" />
              </Button>
            </div>
          </Field>
        </div>
        {monthIssue && <p id="leave-month-error" className={look.warning} role="alert">
          <CircleAlert size={16} aria-hidden="true" />{monthIssue}</p>}
        {unit ? <>
          <Calendar mode="single" month={month} today={today} value={date} locale="zh-TW" weekdayFormat="narrow"
            showOutsideDays={false} onValueChange={(value) => {
              if (!pending && typeof value === "string" && value.startsWith(month + "-")) onDate(value)
            }}>
            <CalendarGrid className={roster.calendar} aria-label={`${month} 單位班表`}>
              <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
              <CalendarWeeks>{(cell) => {
                const working = workingCount(people, worked, cell.date)
                const lanes = people.map((person) => ({
                  own: person.employeeId === viewerId,
                  slots: workWindow(worked.get(person.employeeId), cell.date, 0, dayMinutes),
                })).filter((lane) => lane.slots.length)
                const self = ownDayLabel(viewerId === undefined ? undefined : grouped.get(viewerId)?.get(cell.date), false,
                  longLeaveOn(unit.longLeaves, viewerId, cell.date))
                return (
                  <CalendarDay value={cell.date} className={roster.day} data-weekend={dateWeekday(cell.date) % 6 === 0}
                    aria-label={`${rosterDateLabel(cell.date)}，${self}，${working}/${people.length} 人上班`}>
                    <span className={roster.dayContent}>
                      <span className={roster.dateNumber}>{Number(cell.date.slice(8))}</span>
                      <span className={roster.dayCount} data-filled={working > 0}>
                        {working}<span className={roster.dayCountTotal}>/{people.length}</span>
                      </span>
                      <span className={roster.dayTracks} aria-hidden="true">
                        {lanes.slice(0, 4).map((lane, index) =>
                          <RosterTimeTrack key={index} slots={lane.slots} start={0} end={dayMinutes} own={lane.own} />,
                        )}
                      </span>
                    </span>
                  </CalendarDay>
                )
              }}</CalendarWeeks>
            </CalendarGrid>
          </Calendar>
          <RosterOwnLegend />
        </> : <div className={look.empty}><EmptyDayArt className={look.emptyArt} /><p>目前沒有可顯示的單位班表。</p></div>}
      </section>
      {unit && <RosterDateDetails date={date} people={people} days={grouped} shifts={unit.shifts} weekly={false} draftAvailable
        viewerId={unit.viewerId} ownId={unit.viewerId} longLeaves={unit.longLeaves}
        countText={`${workingCount(people, worked, date)}/${people.length} 人上班`} />}
    </div>
  )
}
