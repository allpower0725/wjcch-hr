"use client"

import { useMemo, useState } from "react"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { CalendarDays, ClipboardList } from "lucide-react"
import { approvalMemberStatusLabels, reviewUnitStatusLabels, type ReviewMonth } from "../lib/roster-approval"
import { dateWeekday, dayMinutes, groupRosterDays, rosterDateLabel, workWindow } from "../lib/roster-calendar"
import { PortalLink } from "./loading-state"
import { ApprovalAction } from "./roster-approval-actions"
import { RosterDateDetails, RosterTimeTrack } from "./roster-overview"
import panel from "./roster-workspace.module.css"
import calendar from "./roster-draft.module.css"
import styles from "./roster-approval.module.css"

export function RosterReviewOverview({ month, today, initialDate, overview }: {
  month: string
  today: string
  initialDate: string
  overview: ReviewMonth
}) {
  const [date, setDate] = useState(initialDate)
  const { people, unit, stage } = overview
  const grouped = useMemo(() => groupRosterDays(overview.days), [overview.days])
  const byPerson = useMemo(() => new Map(people.map((person) => [person.employeeId, person])), [people])
  const received = people.filter((person) => person.status === "submitted" || person.status === "effective").length

  return (
    <>
      <div className={styles.reviewOverview}>
        <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="review-month-title">
          <div className={styles.heading}>
            <h2 className={styles.title} id="review-month-title">{unit.name}月班表一覽</h2>
            {stage && <span className={panel.count}>{received}/{people.length} 人已送出</span>}
          </div>
          <Calendar mode="single" month={month} today={today} value={date} locale="zh-TW" weekdayFormat="narrow"
            showOutsideDays={false} onValueChange={(value) => {
              if (typeof value === "string" && value.startsWith(`${month}-`)) setDate(value)
            }}>
            <CalendarGrid className={calendar.calendar} aria-label={`${unit.name} ${month} 班表`}>
              <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
              <CalendarWeeks>{(cell) => {
                const count = people.filter((person) => grouped.get(person.employeeId)?.has(cell.date)).length
                const lanes = people.map((person) => workWindow(grouped.get(person.employeeId), cell.date, 0, dayMinutes))
                  .filter((slots) => slots.length)
                return <CalendarDay value={cell.date} className={`basic-button ${calendar.day}`} data-tone="primary"
                  data-weekend={dateWeekday(cell.date) % 6 === 0}
                  aria-label={`${rosterDateLabel(cell.date)}，${count}/${people.length} 人已填`}>
                  <span className={calendar.dayContent}>
                    <span className={calendar.dayLabel}>
                      <CalendarDays size={12} aria-hidden="true" />
                      <span className={calendar.dateNumber}>{Number(cell.date.slice(8))}</span>
                    </span>
                    <span className={`${calendar.dayCount} ${styles.reviewDayCount}`} data-filled={count > 0}>
                      {count}/{people.length}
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
          personStatus={(person) => {
            const status = byPerson.get(person.employeeId)?.status
            return status === "draft" || !status ? "未送出" : approvalMemberStatusLabels[status]
          }}
          personAction={(person) => {
            const submissionId = byPerson.get(person.employeeId)?.returnSubmissionId
            return submissionId && <ApprovalAction request={{ action: "returnMember", submissionId, reason: "" }} subject={person.name} />
          }} />
      </div>
      {stage && <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="review-stage-title">
        <div className={styles.heading}>
          <h2 className={styles.title} id="review-stage-title">{unit.name}班表簽核</h2>
          <span className={panel.count}>{reviewUnitStatusLabels[stage.status]}</span>
        </div>
        {stage.reason && <p className={styles.meta}>{stage.reason}</p>}
        {(stage.canSubmit || stage.caseId) && <div className={styles.actions}>
          {stage.canSubmit && <ApprovalAction
            request={{ action: "aggregate", scope: "unit", unitId: stage.unitId, month, batchKey: stage.batchKey ?? undefined }}
            needsHospitalAction={stage.needsHospitalAction} hospitalRecipient={stage.hospitalRecipient}
            subject={stage.batchSize ? `${unit.name} · 本批 ${stage.batchSize} 人` : unit.name} />}
          {stage.caseId && <Button className="basic-button"
            render={<PortalLink href={`/roster/approvals?month=${month}&case=${stage.caseId}&unit=${unit.id}`} />}>
            <ClipboardList size={18} aria-hidden="true" />查看簽核紀錄
          </Button>}
        </div>}
      </section>}
    </>
  )
}
