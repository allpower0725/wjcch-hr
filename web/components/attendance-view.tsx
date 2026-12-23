"use client"

import { Fragment, useId, useRef, useState, type ComponentType, type Ref } from "react"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { CalendarMinus, Check, ChevronLeft, ChevronRight, Circle, ClockAlert, Fingerprint, RefreshCw, Timer, X,
  type LucideProps } from "lucide-react"
import { clock, correctableOvertime, dayActions, dayBadges, dayLabel, dayMarks, daySummary, endpointLabel, endpointTone,
  initialAttendanceDate, isRostered, monthEnd, monthLabel, overtimeMinutes, shiftName, shiftPoints, shiftTimes, summarize, withLongLeaves, type AttendanceAction, type AttendanceDay,
  type AttendanceEndpoint, type AttendanceOvertime, type CalendarMark, type MyAttendance, type ShiftLeave } from "../lib/attendance"
import { formatLeaveHours, leaveTypeLabels } from "../lib/leave-request"
import { compensationLabels, formatMinutes, resultText } from "../lib/overtime"
import { rosterTime } from "../lib/punch-roster"
import { dateWeekday, offsetMonth } from "../lib/roster-calendar"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import maintenance from "./employee-maintenance.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./attendance-view.module.css"

type Icon = ComponentType<LucideProps>

const marks: Record<CalendarMark, { icon: Icon; label: string }> = {
  ok: { icon: Check, label: "正常" },
  late: { icon: ClockAlert, label: "遲到" },
  early: { icon: ClockAlert, label: "早退" },
  missing: { icon: X, label: "缺卡" },
  pending: { icon: Circle, label: "尚未打卡" },
  syncing: { icon: RefreshCw, label: "同步中" },
}

// Late and early share one sign, so the legend lists five.
const legend: { mark: CalendarMark; label: string }[] = [
  { mark: "ok", label: "正常" }, { mark: "late", label: "遲到／早退" }, { mark: "missing", label: "缺卡" },
  { mark: "pending", label: "尚未打卡" }, { mark: "syncing", label: "同步中" },
]

const actions: { action: AttendanceAction; label: string; icon: Icon; page: string }[] = [
  { action: "correction", label: "補打卡", icon: Fingerprint, page: "/corrections" },
  { action: "leave", label: "請假/調班", icon: CalendarMinus, page: "/leave" },
  { action: "overtime", label: "加班申請", icon: Timer, page: "/overtime" },
]

/**
 * One month of the employee's attendance (the signed-in one, or the person an administrator switched to): the month's counts, a calendar marking how each shift was punched,
 * and the picked day's punches with the requests that can be made for it.
 * other: the month is a colleague's, read by their manager in 單位出勤. Nothing can be requested and cases are not linked;
 * monthHref is the address a month is added to, and date the day to pick when it is in the month.
 */
export function AttendanceView({ attendance, other }: { attendance: MyAttendance; other?: { monthHref: string; date?: string } }) {
  const { month, today, firstMonth, lastMonth, hasAccount, exempt, syncedAt } = attendance
  const days = withLongLeaves(attendance.days, attendance.longLeaves)
  const [selected, setSelected] = useState(() =>
    other?.date?.startsWith(`${month}-`) ? other.date : initialAttendanceDate(month, today))
  const whom = other ? "這位同仁" : "您"
  const monthHref = other?.monthHref ?? "/attendance?month="
  const byDate = new Map(days.map((day) => [day.date, day]))
  const counts = summarize(days)
  const overtime = <div><dt>加班</dt><dd>{formatMinutes(overtimeMinutes(attendance.overtime))}</dd></div>
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)
  const details = useRef<HTMLElement>(null)
  const pointer = useRef(false)

  function pick(date: string) {
    setSelected(date)
    // A tap on a stacked calendar brings the day into view; keyboard focus stays in the grid, so nothing moves then.
    if (!pointer.current) return
    pointer.current = false
    requestAnimationFrame(() => {
      const box = details.current?.getBoundingClientRect()
      if (box && box.top > window.innerHeight - 96) details.current?.scrollIntoView({ block: "nearest" })
    })
  }

  return (
    <div className={shared.layout}>
      <section className={`${panel.panel} ${styles.summary}`} aria-labelledby="attendance-month">
        <div className={styles.monthNav}>
          <MonthLink href={monthHref + previous} enabled={previous >= firstMonth} label="上個月" />
          <h2 id="attendance-month" className={styles.month}>{monthLabel(month)}</h2>
          <MonthLink href={monthHref + next} enabled={next <= lastMonth} label="下個月" />
        </div>
        {exempt ? <>
          <p className={styles.note}>{whom}不需打卡，這裡只列出班表與打卡時間，不判定遲到、早退或缺卡。</p>
          <dl className={styles.stats}>{overtime}</dl>
        </> : (
          <dl className={styles.stats}>
            <div><dt>應出勤</dt><dd>{counts.shifts} 班</dd></div>
            <Count label="遲到" value={counts.late} />
            <Count label="早退" value={counts.early} />
            <Count label="缺卡" value={counts.missing} />
            <div><dt>請假</dt><dd>{formatLeaveHours(counts.leaveMinutes)}</dd></div>
            {overtime}
          </dl>
        )}
        {!hasAccount && <p className="notice error">尚未設定打卡帳號，卡機上的打卡無法對應到{whom}，請洽系統管理者。</p>}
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
              <li>班次開始前 2 小時到結束後 4 小時內的打卡屬於該班，前後兩班的範圍重疊時，歸給時間較近的班次。最早一筆是上班卡，晚於開始時間為遲到；最晚一筆是下班卡，早於結束時間為早退。時間以分鐘計，不計秒數。</li>
              <li>多段時段的班次，中間相隔不到 3 小時不必打卡；相隔 3 小時以上，前段下班與後段上班都要打卡，遲到、早退、缺卡各自計算。中間有已核准的加班，且剩下的每段空檔都在 30 分鐘以內時，視為連續出勤，中間不必打卡。相隔期間的打卡歸給時間較近的一段。其餘打卡列為其他打卡。</li>
              <li>只有一筆打卡且落在班次中間時，在班次一半之前算上班卡，一半以後算下班卡。中間要打卡的班次，每段分開判定。</li>
              <li>班次（含相連加班）結束 30 分鐘後才判定缺卡，中間的下班卡在前段結束 30 分鐘後判定。班次結束後 4 小時內補打的下班卡仍會計入；卡機尚未回報這段時間的紀錄時，顯示打卡資料同步中。</li>
              <li>補打卡核准後，該端以補打卡時間判定，原本判為該端的打卡改列其他打卡。</li>
              <li>長假依班表上的日期計算，期間內的班整班算請假；沒有班的日子顯示長假。</li>
              <li>請假核准後，以班次中沒有請假的時段判定上下班；整班請假或整班的請假還在簽核時，不判定這班。</li>
              <li>加班核准後，以核准時段與打卡重疊的時間認列，以分鐘計。接在班後的加班看下班卡，接在班前的看上班卡，單獨的加班兩端都要打卡。加班與班次相隔不到 3 小時時，班次的打卡範圍含加班，下班卡在加班結束 30 分鐘後判定。</li>
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      <div className={styles.board}>
        <section className={`${panel.panel} ${styles.calendarPanel}`} aria-label="出勤月曆">
          {/* Keys stay inside the month; the month buttons above turn it. */}
          <Calendar mode="single" month={month} today={today} value={selected} min={`${month}-01`} max={monthEnd(month)}
            locale="zh-TW" weekdayFormat="narrow" showOutsideDays={false}
            onValueChange={(value) => { if (typeof value === "string" && value.startsWith(`${month}-`)) pick(value) }}>
            <CalendarGrid className={draft.calendar} aria-label={`${monthLabel(month)}出勤`}
              onPointerDown={() => { pointer.current = true }}>
              <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
              <CalendarWeeks>{(cell) => {
                const day = byDate.get(cell.date)
                return (
                  <CalendarDay value={cell.date} className={draft.day}
                    data-weekend={dateWeekday(cell.date) % 6 === 0}
                    aria-label={`${dayLabel(cell.date)}，${daySummary(day, exempt)}`}>
                    <span className={`${draft.dayContent} ${styles.dayContent}`}>
                      <span className={draft.dateNumber}>{Number(cell.date.slice(8))}</span>
                      <DayMarks day={day} exempt={exempt} />
                    </span>
                  </CalendarDay>
                )
              }}</CalendarWeeks>
            </CalendarGrid>
          </Calendar>
          {!exempt && (
            <div className={styles.legend}>
              <p>每天的圖示依打卡順序排列，先上班、後下班</p>
              <ul>
                {legend.map(({ mark, label }) => {
                  const Sign = marks[mark].icon
                  return <li key={mark}><Sign className={styles.mark} data-mark={mark} aria-hidden="true" />{label}</li>
                })}
                <li><span className={styles.code} aria-hidden="true">A</span>尚未開始的班別</li>
                <li><span className={styles.off} aria-hidden="true">休</span>休假</li>
                <li><span className={styles.leave} aria-hidden="true">假</span>請假</li>
              </ul>
            </div>
          )}
        </section>
        <DayDetails key={selected} ref={details} day={byDate.get(selected) ?? { date: selected, punches: [] }}
          today={today} exempt={exempt} hasAccount={hasAccount} own={!other} overtimeFrom={attendance.overtimeFrom} rostered={isRostered(days)}
          overtime={(attendance.overtime ?? []).filter((item) => item.date === selected)} />
      </div>
    </div>
  )
}

function DayMarks({ day, exempt }: { day?: AttendanceDay; exempt: boolean }) {
  const shown = dayMarks(day, exempt)
  if (shown.kind === "none") return null
  if (shown.kind === "off") return <span className={styles.off} aria-hidden="true">休</span>
  if (shown.kind === "leave") return <span className={styles.leave} aria-hidden="true">假</span>
  if (shown.kind === "code") return <span className={styles.code} aria-hidden="true">{shown.code}</span>
  return (
    <span className={styles.marks} aria-hidden="true">
      {shown.marks.map((mark, index) => {
        const Sign = marks[mark].icon
        return <Sign key={index} className={styles.mark} data-mark={mark} />
      })}
    </span>
  )
}

function MonthLink({ href, enabled, label }: { href: string; enabled: boolean; label: string }) {
  const Icon = label === "上個月" ? ChevronLeft : ChevronRight
  const icon = <Icon size={20} aria-hidden="true" />
  return enabled
    ? <Button className={draft.navButton} aria-label={label} render={<PortalLink href={href} />}>{icon}</Button>
    : <Button className={draft.navButton} aria-label={label} disabled>{icon}</Button>
}

function Count({ label, value }: { label: string; value: number }) {
  return <div data-tone={value ? "issue" : undefined}><dt>{label}</dt><dd>{value} 次</dd></div>
}

/** The picked day: its shift and punches, then for one's own day the requests, each available or with the reason it is not. */
function DayDetails({ ref, day, today, exempt, hasAccount, own, overtime, overtimeFrom, rostered }: {
  ref: Ref<HTMLElement>
  day: AttendanceDay
  today: string
  exempt: boolean
  hasAccount: boolean
  own: boolean
  overtime: AttendanceOvertime[]
  overtimeFrom?: string
  rostered: boolean
}) {
  const id = useId()
  const { shift, punches, date } = day
  const badges = dayBadges(day, exempt)
  const points = shift ? shiftPoints(shift, date) : []
  const judged = points.length > 0
  const times = shift ? shiftTimes(shift, date) : []
  const blocked = dayActions(day, today, exempt, hasAccount, overtimeFrom, rostered)
  // Overtime can lack a punch on a day whose shift does not, or that has none.
  const overtimeCase = blocked.correction && hasAccount && !exempt ? correctableOvertime(overtime, today) : undefined
  // Punches already shown as the clock-in or clock-out are not repeated.
  const listed = judged ? punches.filter((punch) => punch.role === "extra") : punches

  return (
    <section ref={ref} className={`${panel.panel} ${styles.details}`} aria-labelledby={`${id}-title`}
      data-tone={badges.some((badge) => badge.tone === "issue") ? "issue" : undefined}>
      <header className={styles.detailsHead}>
        <h2 id={`${id}-title`} className={styles.sectionTitle}>{dayLabel(date)}</h2>
        <span className={styles.badges}>
          {badges.map((badge) => <span key={badge.label} className={styles.badge} data-tone={badge.tone}>{badge.label}</span>)}
        </span>
      </header>
      <dl className={styles.facts}>
        <div>
          <dt>班次</dt>
          <dd>{shift ? <>{shiftName(shift)}{times.map((time, index) => <Fragment key={index}>{index === 0 && " "}<span className={styles.segment}>{time}{index < times.length - 1 && "、"}</span></Fragment>)}</> : "尚未排班"}</dd>
        </div>
        {points.map(({ key, label, point }) => <div key={key}><dt>{label}</dt><dd><Endpoint point={point} date={date} /></dd></div>)}
        {shift?.leave && <div><dt>請假</dt><dd><LeaveFact leave={shift.leave} linked={own} /></dd></div>}
        {overtime.length > 0 && <div><dt>加班</dt><dd className={styles.overtime}>
          {overtime.map((item) => <OvertimeFact key={item.caseId} item={item} date={date} linked={own} />)}</dd></div>}
        {(listed.length > 0 || !judged) && (
          <div>
            <dt>{judged ? "其他打卡" : "打卡"}</dt>
            <dd>{listed.length ? listed.map((punch) => clock(punch.at, date)).join("、") : "沒有打卡"}</dd>
          </div>
        )}
      </dl>
      {own && <div className={styles.requests}>
        <ul className={styles.actions} aria-label="申請">
          {actions.map(({ action, label, icon: Sign, page }) => {
            const correcting = action === "correction" && overtimeCase
            const reason = correcting ? null : blocked[action]
            const href = correcting ? `${page}?month=${date.slice(0, 7)}&overtime=${overtimeCase}` : `${page}?date=${date}`
            const content = <><Sign size={18} aria-hidden="true" /><span>{label}</span></>
            return (
              <li key={action}>
                {reason
                  ? <Button className={buttons.basic} data-tone="primary" disabled focusableWhenDisabled
                    aria-describedby={`${id}-${action}`}>
                    {content}
                  </Button>
                  : <Button className={buttons.basic} data-tone="primary" render={<PortalLink href={href} />}>
                    {content}
                  </Button>}
                {reason && <p id={`${id}-${action}`} className={styles.reason}>{reason}</p>}
              </li>
            )
          })}
        </ul>
      </div>}
    </section>
  )
}

/** Approved leave in the shift, with its types, and each leave being approved, linked to its case for the person themselves. */
function LeaveFact({ leave, linked }: { leave: ShiftLeave; linked: boolean }) {
  const { approved, pending } = leave
  return (
    <span className={styles.endpoint}>
      {approved && <span>{approved.whole && "整班 "}{formatLeaveHours(approved.minutes)}
        （{approved.types.map((type) => leaveTypeLabels[type] ?? type).join("、")}）</span>}
      {pending && (linked ? pending.caseIds.map((caseId, index) => (
        <PortalLink key={caseId} className={styles.state} data-tone="notice" href={`/leave?case=${caseId}`}>
          請假簽核中{pending.caseIds.length > 1 && ` ${index + 1}`}
        </PortalLink>
      )) : <span className={styles.state} data-tone="notice">請假簽核中</span>)}
    </span>
  )
}

/** 17:00–19:00 補休 已認列 1 小時 47 分, linked to its request for the person themselves. */
function OvertimeFact({ item, date, linked }: { item: AttendanceOvertime; date: string; linked: boolean }) {
  const times = `${clock(item.startsAt, date)}–${clock(item.endsAt, date)}`
  const { label, tone } = item.status === "submitted" ? { label: "簽核中", tone: "notice" }
    : item.result ? resultText(item.result, item.startsAt, item.endsAt) : { label: "已核准", tone: "ok" }
  return (
    <span className={styles.endpoint}>
      {linked ? <PortalLink href={`/overtime?case=${item.caseId}`}>{times}</PortalLink> : <span>{times}</span>}
      <span>{compensationLabels[item.compensation]}</span>
      <span className={styles.state} data-tone={tone}>{label}</span>
    </span>
  )
}

/** One end as judged: an approved correction says so with the punch it replaced, a pending one is marked. */
function Endpoint({ point, date }: { point: AttendanceEndpoint; date: string }) {
  return (
    <span className={styles.endpoint}>
      {point.corrected && <span>補打卡</span>}
      {point.at && <time dateTime={point.at}>{clock(point.at, date)}</time>}
      <span className={styles.state} data-tone={endpointTone(point)}>{endpointLabel(point)}</span>
      {point.corrected && point.punchedAt && <span className={styles.state} data-tone="neutral">
        原打卡 <time dateTime={point.punchedAt}>{clock(point.punchedAt, date)}</time></span>}
      {point.pendingCaseId && <span className={styles.state} data-tone="notice">補打卡簽核中</span>}
    </span>
  )
}
