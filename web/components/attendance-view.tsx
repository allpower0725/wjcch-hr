"use client"

import { Fragment, useState } from "react"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { ChevronLeft, ChevronRight, CircleCheck } from "lucide-react"
import { clock, dayBadges, dayLabel, endpointLabel, endpointTone, hasIssue, monthLabel, shiftName,
  shiftTimes, summarize, type AttendanceDay, type AttendanceEndpoint, type MyAttendance } from "../lib/attendance"
import { rosterTime } from "../lib/punch-roster"
import { offsetMonth } from "../lib/roster-calendar"
import { PortalLink } from "./loading-state"
import shared from "./line-binding-admin.module.css"
import maintenance from "./employee-maintenance.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./attendance-view.module.css"

type Filter = "all" | "issues"

/** One month of the signed-in employee's attendance: the month's counts, then every day, newest first. */
export function AttendanceView({ attendance, switched }: { attendance: MyAttendance; switched: boolean }) {
  const [filter, setFilter] = useState<Filter>("all")
  const { month, today, firstMonth, hasAccount, exempt, syncedAt, days } = attendance
  const counts = summarize(days)
  const newest = [...days].reverse()
  const shown = filter === "issues" ? newest.filter(hasIssue) : newest
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)

  return (
    <div className={shared.layout}>
      {switched && <p className="notice info">打卡紀錄依實際登入的帳號顯示，不隨驗收身分切換。</p>}
      <section className={`${panel.panel} ${styles.summary}`} aria-labelledby="attendance-month">
        <div className={styles.monthNav}>
          <MonthLink month={previous} enabled={previous >= firstMonth} label="上個月" />
          <h2 id="attendance-month" className={styles.month}>{monthLabel(month)}</h2>
          <MonthLink month={next} enabled={next <= today.slice(0, 7)} label="下個月" />
        </div>
        {exempt ? (
          <p className={styles.note}>您不需打卡，這裡只列出班表與打卡時間，不判定遲到、早退或缺卡。</p>
        ) : (
          <dl className={styles.stats}>
            <div><dt>應出勤</dt><dd>{counts.shifts} 班</dd></div>
            <Count label="遲到" value={counts.late} />
            <Count label="早退" value={counts.early} />
            <Count label="缺卡" value={counts.missing} />
            <Count label="待查" value={counts.review} />
          </dl>
        )}
        {!hasAccount && <p className="notice error">尚未設定打卡帳號，卡機上的打卡無法對應到您，請洽系統管理者。</p>}
        {syncedAt && <p className={styles.note}>打卡資料更新至 <time dateTime={syncedAt}>{rosterTime(syncedAt)}</time>。</p>}
        <Collapsible>
          <h3 className={maintenance.disclosureHeading}>
            <CollapsibleTrigger className={maintenance.disclosure}>
              <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />判定方式
            </CollapsibleTrigger>
          </h3>
          <CollapsiblePanel hiddenUntilFound>
            <ul className={styles.rules}>
              <li>以已生效的班表比對，兩台卡機的打卡一起計算。跨午夜的班次歸在班表上的日期。</li>
              <li>班次開始前 2 小時到結束後 2 小時內的打卡屬於該班。最早一筆是上班卡，晚於開始時間為遲到；最晚一筆是下班卡，早於結束時間為早退。時間以分鐘計，不計秒數。</li>
              <li>多段時段的班次只看第一段開始與最後一段結束，中間休息不必打卡。其餘打卡列為其他打卡。</li>
              <li>只有一筆打卡且落在班次中間時，無法判定是上班或下班，列為待查。</li>
              <li>班次結束 2 小時後才判定缺卡；卡機尚未回報這段時間的紀錄時，顯示打卡資料同步中。</li>
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      <section className={styles.section} aria-labelledby="attendance-days">
        <div className={styles.daysHead}>
          <h2 id="attendance-days" className={styles.sectionTitle}>每日出勤</h2>
          {!exempt && (
            <SegmentedControl aria-label="每日出勤顯示範圍" className={`${draft.switch} ${styles.filter}`}
              value={filter} onValueChange={(value) => setFilter(value as Filter)}>
              <SegmentedControlItem value="all">全部</SegmentedControlItem>
              <SegmentedControlItem value="issues">只看異常</SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>
        {shown.length ? (
          <ol className={shared.cards}>
            {shown.map((day) => <li key={day.date}><DayCard day={day} exempt={exempt} /></li>)}
          </ol>
        ) : filter === "issues" ? (
          <p className={styles.allClear}><CircleCheck size={20} aria-hidden="true" />{monthLabel(month)}沒有異常。</p>
        ) : (
          <p className={shared.empty}>{monthLabel(month)}沒有已生效的班表，也沒有打卡紀錄。</p>
        )}
      </section>
    </div>
  )
}

function MonthLink({ month, enabled, label }: { month: string; enabled: boolean; label: string }) {
  const Icon = label === "上個月" ? ChevronLeft : ChevronRight
  const icon = <Icon size={20} aria-hidden="true" />
  return enabled
    ? <Button className={draft.navButton} aria-label={label} render={<PortalLink href={`/attendance?month=${month}`} />}>{icon}</Button>
    : <Button className={draft.navButton} aria-label={label} disabled>{icon}</Button>
}

function Count({ label, value }: { label: string; value: number }) {
  return <div data-tone={value ? "issue" : undefined}><dt>{label}</dt><dd>{value} 次</dd></div>
}

function DayCard({ day, exempt }: { day: AttendanceDay; exempt: boolean }) {
  const { shift, punches, date } = day
  const badges = dayBadges(day, exempt)
  const judged = Boolean(shift?.in && shift.out)
  const review = shift?.in?.state === "review"
  const times = shift ? shiftTimes(shift, date) : []
  // Punches already shown as the clock-in or clock-out are not repeated.
  const listed = judged ? punches.filter((punch) => punch.role === "extra") : punches

  return (
    <article className={`${shared.card} ${styles.day}`} data-tone={badges.some((badge) => badge.tone === "issue") ? "issue" : undefined}>
      <header>
        <h3>{dayLabel(date)}</h3>
        <span className={styles.badges}>
          {badges.map((badge) => <span key={badge.label} className={styles.badge} data-tone={badge.tone}>{badge.label}</span>)}
        </span>
      </header>
      <dl className={styles.facts}>
        <div>
          <dt>班次</dt>
          <dd>{shift ? <>{shiftName(shift)}{times.map((time, index) => <Fragment key={index}>{index === 0 && " "}<span className={styles.segment}>{time}{index < times.length - 1 && "、"}</span></Fragment>)}</> : "尚未排班"}</dd>
        </div>
        {judged && !review && shift?.in && shift.out && <>
          <div><dt>上班</dt><dd><Endpoint point={shift.in} date={date} /></dd></div>
          <div><dt>下班</dt><dd><Endpoint point={shift.out} date={date} /></dd></div>
        </>}
        {review && (
          <div>
            <dt>待查</dt>
            <dd>{punches.filter((punch) => punch.role === "review").map((punch) => clock(punch.at, date)).join("、")}
              ，只有一筆打卡，無法判定是上班或下班</dd>
          </div>
        )}
        {listed.length > 0 && (
          <div>
            <dt>{judged ? "其他打卡" : "打卡"}</dt>
            <dd>{listed.map((punch) => clock(punch.at, date)).join("、")}</dd>
          </div>
        )}
      </dl>
    </article>
  )
}

function Endpoint({ point, date }: { point: AttendanceEndpoint; date: string }) {
  return (
    <span className={styles.endpoint}>
      {point.at && <time dateTime={point.at}>{clock(point.at, date)}</time>}
      <span className={styles.state} data-tone={endpointTone(point)}>{endpointLabel(point)}</span>
    </span>
  )
}

