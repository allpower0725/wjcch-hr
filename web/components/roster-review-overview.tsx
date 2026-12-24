"use client"

import { useMemo, useState } from "react"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { approvalMemberStatusLabels, rosterMonthLabel, type ReviewMonth } from "../lib/roster-approval"
import { dateWeekday, dayMinutes, groupRosterDays, rosterDateLabel, workWindow } from "../lib/roster-calendar"
import { longLeaveOn, workedDays } from "../lib/long-leave"
import { ApprovalAction } from "./roster-approval-actions"
import { RosterChanges } from "./roster-changes"
import { RosterDateDetails, RosterTimeTrack } from "./roster-overview"
import panel from "./roster-workspace.module.css"
import calendar from "./roster-draft.module.css"
import styles from "./roster-approval.module.css"

/** A unit's roster for one month: a calendar of who works each day, and the chosen day with each person's state. */
export function RosterReviewOverview({ month, today, initialDate, overview }: {
  month: string
  today: string
  initialDate: string
  overview: ReviewMonth
}) {
  const [date, setDate] = useState(initialDate)
  const { people, unit, longLeaves } = overview
  const grouped = useMemo(() => groupRosterDays(overview.days), [overview.days])
  const worked = useMemo(() => workedDays(grouped, longLeaves), [grouped, longLeaves])
  // What this case changes in the roster in force, for whoever approves it.
  const changed = useMemo(() => people.flatMap((person) => {
    const days = (overview.changes ?? []).filter((change) => change.employeeId === person.employeeId)
      .map(({ date, before, after }) => ({ date, before: before ?? undefined, after: after ?? undefined }))
    return days.length ? [{ person, days }] : []
  }), [people, overview.changes])
  const changedOn = (day: string) => changed.filter((item) => item.days.some((change) => change.date === day)).length
  const byPerson = useMemo(() => new Map(people.map((person) => [person.employeeId, person])), [people])

  return (
      <div className={styles.reviewOverview}>
        {changed.length > 0 && <section className={`${panel.panel} ${styles.stack} ${styles.reviewChanges}`} aria-labelledby="review-changes-title">
          <h2 className={styles.title} id="review-changes-title">和生效中班表不同（{changed.length} 人 {overview.changes?.length} 天）</h2>
          <RosterChanges changes={changed} shifts={overview.shifts} />
        </section>}
        <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="review-month-title">
          <h2 className={styles.title} id="review-month-title">{unit.name}每日班表</h2>
          <Calendar mode="single" month={month} today={today} value={date} locale="zh-TW" weekdayFormat="narrow"
            showOutsideDays={false} onValueChange={(value) => {
              if (typeof value === "string" && value.startsWith(`${month}-`)) setDate(value)
            }}>
            <CalendarGrid className={calendar.calendar} aria-label={`${unit.name} ${month} 班表`}>
              <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
              <CalendarWeeks>{(cell) => {
                const filled = (person: { employeeId: number }) => grouped.get(person.employeeId)?.has(cell.date)
                const count = people.filter(filled).length
                // Someone on 長假 has nothing to fill in that day.
                const due = people.filter((person) => filled(person) || !longLeaveOn(longLeaves, person.employeeId, cell.date)).length
                const moved = changedOn(cell.date)
                const lanes = people.map((person) => workWindow(worked.get(person.employeeId), cell.date, 0, dayMinutes))
                  .filter((slots) => slots.length)
                return <CalendarDay value={cell.date} className={calendar.day} data-weekend={dateWeekday(cell.date) % 6 === 0}
                  aria-label={`${rosterDateLabel(cell.date)}，${count}/${due} 人已填${moved ? `，${moved} 人異動` : ""}`} data-changed={moved > 0 || undefined}>
                  <span className={calendar.dayContent}>
                    <span className={calendar.dateNumber}>{Number(cell.date.slice(8))}</span>
                    <span className={`${calendar.dayCount} ${styles.reviewDayCount}`} data-filled={count > 0}>
                      {count}/{due}
                    </span>
                    <span className={calendar.dayTracks} aria-hidden="true">
                      {lanes.slice(0, 4).map((slots, index) =>
                        <RosterTimeTrack key={index} slots={slots} start={0} end={dayMinutes} />,
                      )}
                    </span>
                  </span>
                </CalendarDay>
              }}</CalendarWeeks>
            </CalendarGrid>
          </Calendar>
        </section>
        <RosterDateDetails date={date} people={people} days={grouped} shifts={overview.shifts} weekly={false} draftAvailable
          longLeaves={longLeaves}
          personStatus={(person) => {
            const status = byPerson.get(person.employeeId)?.status
            return status === "draft" || !status ? "未送出" : approvalMemberStatusLabels[status]
          }}
          personAction={(person) => {
            const submissionId = byPerson.get(person.employeeId)?.returnSubmissionId
            return submissionId && <ApprovalAction request={{ action: "returnMember", submissionId, reason: "" }}
              subject={person.name} facts={[["員工", person.name], ["班表", rosterMonthLabel(month)]]} outlined />
          }} />
      </div>
  )
}
