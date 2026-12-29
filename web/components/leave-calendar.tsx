"use client"

import { useMemo, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import type { LeaveUnitCalendar } from "../lib/leave-calendar-db"
import { dateWeekday, dayMinutes, groupRosterDays, hasCarriedWork, rosterDateLabel, workWindow } from "../lib/roster-calendar"
import { longLeaveOn, onLeaveDay, workedDays } from "../lib/long-leave"
import { ownDayLabel, ownFirst, workingCount } from "../lib/roster-view"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback } from "./loading-state"
import { PeriodNav } from "./period-nav"
import { RosterDateDetails, RosterOwnLegend, RosterTimeTrack } from "./roster-overview"
import panel from "./roster-workspace.module.css"
import roster from "./roster-draft.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-calendar.module.css"

/**
 * The unit calendar of 請假/調班: the viewer's unit on its effective rosters for the month, the viewer's own shifts first
 * and in red, and the chosen day in detail. The month turns the whole page, 我的申請 included, to another month.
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
  const viewerId = unit?.viewerId
  const grouped = useMemo(() => groupRosterDays(unit?.days ?? []), [unit])
  // Who works each day: approved leave takes its people's whole shifts out.
  const worked = useMemo(() => workedDays(grouped, unit?.longLeaves, unit?.leaveDays), [grouped, unit])
  // The viewer comes first, in the day's tracks and in its list.
  const people = useMemo(() => ownFirst(unit?.people ?? [], viewerId), [unit, viewerId])

  function changeMonth(target: string) {
    if (!pending) startNavigation(() => router.push(`/leave?month=${target}`, { scroll: false }))
  }

  return (
    <div className={`${roster.surface} ${styles.surface}`} data-view="month" aria-busy={pending}>
      <LoadingFeedback message={pending ? "正在載入請假/調班…" : undefined} />
      <section className={`${panel.panel} ${styles.panel}`} aria-labelledby="leave-calendar-title">
        <div className={styles.header}>
          <h2 id="leave-calendar-title" className={look.title}>單位班表</h2>
          {unit && <span className={panel.count}>{unit.unitName}</span>}
          <PeriodNav className={styles.period} label="班表月份" value={month} today={today} min={firstMonth} max={lastMonth}
            pending={pending} select={changeMonth} />
        </div>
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
                const ownDay = viewerId === undefined ? undefined : grouped.get(viewerId)?.get(cell.date)
                const self = ownDayLabel(ownDay, false, longLeaveOn(unit.longLeaves, viewerId, cell.date),
                  onLeaveDay(unit.leaveDays, ownDay))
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
                          <RosterTimeTrack key={index} slots={lane.slots} start={0} end={dayMinutes} showCarried own={lane.own} />,
                        )}
                      </span>
                    </span>
                  </CalendarDay>
                )
              }}</CalendarWeeks>
            </CalendarGrid>
          </Calendar>
          <RosterOwnLegend carried={hasCarriedWork(worked)} />
        </> : <div className={look.empty}><EmptyDayArt className={look.emptyArt} /><p>目前沒有可顯示的單位班表。</p></div>}
      </section>
      {unit && <RosterDateDetails date={date} people={people} days={grouped} shifts={unit.shifts} weekly={false} draftAvailable showCarried
        viewerId={unit.viewerId} ownId={unit.viewerId} longLeaves={unit.longLeaves} leaveDays={unit.leaveDays}
        countText={`${workingCount(people, worked, date)}/${people.length} 人上班`} />}
    </div>
  )
}
