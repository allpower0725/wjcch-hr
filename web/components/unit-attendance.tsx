"use client"

import { Fragment, useEffect, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { CalendarMinus, CalendarOff, CalendarX2, ChevronLeft, ChevronRight, ClockAlert, Clock3, UserCheck, UserX,
  type LucideIcon } from "lucide-react"
import { clock, dayIssues, dayLabel, daySummary, initialAttendanceDate, monthLabel, onLeaveThroughout, shiftName, shiftPoints,
  shiftTimes, monthEnd, validAttendanceMonth } from "../lib/attendance"
import { rosterTime } from "../lib/punch-roster"
import { formatLeaveHours } from "../lib/leave-request"
import { dateWeekday, offsetDate, offsetMonth } from "../lib/roster-calendar"
import { validRosterDate } from "../lib/roster-draft"
import { dayHeadline, dayRange, earliestSync, groupDay, groupMonth, monthCell, rowBadges, unitAttendanceHref,
  type MonthCell, type UnitAttendance, type UnitAttendanceView, type UnitDay, type UnitDayRow,
  type UnitMonth } from "../lib/unit-attendance"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { UnitAttendanceArt } from "./unit-attendance-art"
import { UnitSelect } from "./unit-select"
import cards from "./approval-card-list.module.css"
import draft from "./roster-draft.module.css"
import maintenance from "./employee-maintenance.module.css"
import panel from "./roster-workspace.module.css"
import shared from "./line-binding-admin.module.css"
import styles from "./unit-attendance.module.css"

gsap.registerPlugin(useGSAP)

/**
 * 單位出勤, a day or the month it lies in: how everyone stands in a line or two, then the people, those with a problem
 * first. Each person opens their own month.
 */
export function UnitAttendanceBoard({ data, view, date }: { data: UnitAttendance; view: UnitAttendanceView; date: string }) {
  const { today, unitId: unit, units, people, firstMonth, lastMonth } = data
  const monthly = view === "month"
  const month = date.slice(0, 7)
  const router = useRouter()
  const [navigating, startNavigation] = useTransition()
  const root = useRef<HTMLDivElement>(null)
  const shown = useRef({ view, date })
  const { min, max } = dayRange(data)
  const previous = offsetDate(date, -1)
  const next = offsetDate(date, 1)
  const synced = earliestSync(people)
  const relative = dayHeadline(date, today)
  // Today stays out of the address, so the page opened again tomorrow shows tomorrow.
  const href = (to: { view?: UnitAttendanceView; unit?: number | null; date?: string; person?: number }) => {
    const target = { view, unit, date, ...to }
    return unitAttendanceHref({ ...target, date: target.date === today ? undefined : target.date })
  }
  const open = (to: { view?: UnitAttendanceView; unit?: number | null; date?: string }) =>
    startNavigation(() => router.push(href(to), { scroll: false }))
  const severalUnits = units.length > 1
  const monthDate = (target: string) => initialAttendanceDate(target, today)

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const settle = { ease: "power2.out", clearProps: "transform,opacity" }
      gsap.from("[data-stat]", { ...settle, y: 8, opacity: 0, duration: 0.34, stagger: 0.07, delay: 0.1 })
      gsap.from("[data-unit-art]", {
        ...settle, scale: 0.88, rotation: -4, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
      })
      gsap.from("[data-unit-art] [data-art-float]", { ...settle, y: 6, opacity: 0, duration: 0.5, stagger: 0.06, delay: 0.15 })
    })
    return () => media.revert()
  }, { scope: root })

  // Another day or month slides in from the side it lies on, the other view from below.
  useGSAP(() => {
    const last = shown.current
    if (last.date === date && last.view === view) return
    const from = last.view !== view ? { y: 10 } : { x: date > last.date ? 18 : -18 }
    shown.current = { view, date }
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-day-part]", {
        ...from, opacity: 0, duration: 0.34, stagger: 0.05, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [date, view], revertOnUpdate: true })

  const grouped = monthly ? { month: groupMonth(people) } : { day: groupDay(people, date) }
  const { counts } = grouped.month ?? grouped.day
  const figures: [string, number, "人" | "次"][] = [
    ...(grouped.month ? [["有異常", grouped.month.counts.people, "人"]]
      : [["上班", grouped.day.counts.working, "人"], ["休假與請假", grouped.day.counts.off, "人"],
        ["班表未生效", grouped.day.counts.unrostered, "人"]]) as [string, number, "人"][],
    ["缺卡", counts.missing, "次"], ["遲到", counts.late, "次"], ["早退", counts.early, "次"],
  ]
  const parts = { withUnit: severalUnits, personHref: (person: number) => href({ person }) }

  return (
    <div ref={root} className={`${shared.layout} ${styles.layout}`}>
      <LoadingFeedback message={navigating ? "載入中，請稍候…" : undefined} />

      <section className={`${panel.panel} ${styles.controls}`} aria-label={monthly ? "選擇檢視、單位與月份" : "選擇檢視、單位與日期"}>
        <SegmentedControl className={`${draft.switch} ${styles.view}`} aria-label="檢視" value={view}
          onValueChange={(value) => { if (value !== view && (value === "day" || value === "month")) open({ view: value }) }}>
          <SegmentedControlItem value="day">當日</SegmentedControlItem>
          <SegmentedControlItem value="month">本月</SegmentedControlItem>
        </SegmentedControl>
        {severalUnits && (
          <div className={styles.unit}>
            <UnitSelect units={units} value={unit} all="全部所轄單位" change={(value) => open({ unit: value })} />
          </div>
        )}
        <div className={styles.dayNav}>
          {monthly ? (
            <>
              <StepLink href={href({ date: monthDate(offsetMonth(month, -1)) })} enabled={month > firstMonth} label="上個月" />
              <PeriodInput key="month" type="month" value={month} min={firstMonth} max={lastMonth}
                change={(value) => open({ date: monthDate(value) })} />
              <StepLink href={href({ date: monthDate(offsetMonth(month, 1)) })} enabled={month < lastMonth} label="下個月" />
            </>
          ) : (
            <>
              <StepLink href={href({ date: previous })} enabled={previous >= min} label="前一天" />
              <PeriodInput key="date" type="date" value={date} min={min} max={max} change={(value) => open({ date: value })} />
              <StepLink href={href({ date: next })} enabled={next <= max} label="後一天" />
            </>
          )}
        </div>
      </section>

      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="unit-period">
        <UnitAttendanceArt className={styles.art} />
        <h2 id="unit-period" className={styles.day} data-stat>
          {monthly ? monthLabel(month) : <>{relative && <span>{relative} </span>}{dayLabel(date)}</>}
        </h2>
        <dl className={styles.stats} data-day-part>
          {figures.map(([label, count, unit]) => (
            <div key={label} data-stat data-tone={count && (unit === "次" || label === "有異常") ? "issue" : undefined}>
              <dt>{label}</dt><dd><span className={styles.number}>{count}</span> {unit}</dd>
            </div>
          ))}
        </dl>
        {synced && <p className={styles.note}>打卡資料更新至 <time dateTime={synced}>{rosterTime(synced)}</time>。</p>}
      </section>

      {people.length === 0 ? (
        <div className={cards.empty}><EmptyDayArt className={cards.emptyArt} /><p>這個範圍目前沒有同仁。</p></div>
      ) : grouped.month ? <MonthPeople {...parts} group={grouped.month} month={month} today={today} />
        : <DayPeople {...parts} day={grouped.day} />}
    </div>
  )
}

type Parts = { withUnit: boolean; personHref(person: number): string }

function People({ rows, withUnit, personHref }: Parts & { rows: UnitDayRow[] }) {
  return (
    <ul className={styles.people}>
      {rows.map((row) => (
        <PersonCard key={row.person.employeeId} row={row} withUnit={withUnit} href={personHref(row.person.employeeId)} />
      ))}
    </ul>
  )
}

/** People with nothing to look at, closed until asked for. */
function Folded({ title, rows, ...parts }: Parts & { title: string; rows: UnitDayRow[] }) {
  return rows.length > 0 && (
    <section className={`${panel.panel} ${styles.away}`} aria-label={title} data-day-part>
      <Collapsible>
        <h2 className={maintenance.disclosureHeading}>
          <CollapsibleTrigger className={maintenance.disclosure}>
            <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
            <span className={styles.awayTitle}>{title}</span>
            <span className={panel.count}>{rows.length} 人</span>
          </CollapsibleTrigger>
        </h2>
        <CollapsiblePanel hiddenUntilFound>
          {/* The space above stays inside the panel, so a closed one is hidden until found. */}
          <div className={styles.panelBody}><People rows={rows} {...parts} /></div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )
}

function DayPeople({ day, ...parts }: Parts & { day: UnitDay }) {
  return (
    <>
      <section className={`${panel.panel} ${styles.working}`} aria-labelledby="unit-working" data-day-part>
        <div className={cards.heading}>
          <h2 id="unit-working" className={cards.title}>上班同仁</h2>
          <span className={panel.count}>{day.counts.working} 人</span>
        </div>
        {day.working.length ? <People rows={day.working} {...parts} /> : <p className={styles.note}>這天沒有上班的同仁。</p>}
      </section>
      <Folded title="休假、請假與班表未生效" rows={day.away} {...parts} />
    </>
  )
}

const cellMarks: Record<MonthCell, { text: string; label: string }> = {
  missing: { text: "缺", label: "缺卡" }, late: { text: "遲", label: "遲到" }, early: { text: "早", label: "早退" },
  leave: { text: "假", label: "請假" }, shift: { text: "·", label: "有班，沒有異常" },
}

/** Everyone's month: a row of days and counts each, or, where the days do not fit, a card with the counts alone. */
function MonthPeople({ group, month, today, ...parts }: Parts & { group: UnitMonth; month: string; today: string }) {
  const last = Number(monthEnd(month).slice(8))
  const dates = Array.from({ length: last }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`)
  const kind = (date: string) => date === today ? "today" : dateWeekday(date) % 6 === 0 ? "weekend" : undefined
  return (
    <>
      <section className={`${panel.panel} ${styles.working}`} aria-labelledby="unit-month" data-day-part>
        <div className={cards.heading}>
          <h2 id="unit-month" className={cards.title}>同仁出勤</h2>
          <ul className={styles.legend} aria-label="圖例">
            {(Object.keys(cellMarks) as MonthCell[]).map((cell) => (
              <li key={cell}>
                <span className={styles.mark} data-cell={cell} aria-hidden="true">{cellMarks[cell].text}</span>{cellMarks[cell].label}
              </li>
            ))}
          </ul>
          <span className={panel.count}>{group.rows.length} 人</span>
        </div>
        {group.rows.length === 0 ? <p className={styles.note}>這個月沒有已生效的班表。</p> : (
          <table className={styles.month} aria-labelledby="unit-month">
            <thead>
              <tr>
                <th scope="col" className={styles.nameColumn}>姓名</th>
                {dates.map((date) => (
                  <th key={date} scope="col" data-kind={kind(date)}>
                    <span aria-hidden="true">{Number(date.slice(8))}<small>{"日一二三四五六"[dateWeekday(date)]}</small></span>
                    <span className="sr-only">{dayLabel(date)}</span>
                  </th>
                ))}
                <th scope="col" className={styles.wideColumn}>應出勤</th>
                <th scope="col" className={styles.countColumn}>缺卡</th>
                <th scope="col" className={styles.countColumn}>遲到</th>
                <th scope="col" className={styles.countColumn}>早退</th>
                <th scope="col" className={styles.wideColumn}>請假</th>
              </tr>
            </thead>
            <tbody>
              {group.rows.map(({ person, days, counts }) => (
                <tr key={person.employeeId}>
                  <th scope="row">
                    <PortalLink className={styles.nameLink} href={parts.personHref(person.employeeId)} prefetch={false}>
                      {person.name}
                    </PortalLink>
                    <span className={styles.about}>
                      {[parts.withUnit ? person.unit : person.employeeNo, person.onLeave && "留職停薪",
                        person.exempt ? "免打卡" : !person.hasAccount && "未設定打卡帳號"].filter(Boolean).join("・")}
                    </span>
                  </th>
                  {dates.map((date) => {
                    const day = days.get(date)
                    const cell = monthCell(day)
                    const summary = daySummary(day, person.exempt)
                    return (
                      <td key={date} className={styles.dayCell} data-kind={kind(date)}>
                        {cell && (
                          <span className={styles.mark} data-cell={cell} title={`${dayLabel(date)}，${summary}`} aria-hidden="true">
                            {cellMarks[cell].text}
                          </span>
                        )}
                        <span className="sr-only">{summary}</span>
                      </td>
                    )
                  })}
                  <MonthCount label="應出勤" value={String(counts.shifts)} unit="班" />
                  <MonthCount label="缺卡" value={String(counts.missing)} unit="次" issue={counts.missing > 0} />
                  <MonthCount label="遲到" value={String(counts.late)} unit="次" issue={counts.late > 0} />
                  <MonthCount label="早退" value={String(counts.early)} unit="次" issue={counts.early > 0} />
                  <MonthCount label="請假" value={formatLeaveHours(counts.leaveMinutes).replace(" 小時", "")} unit="小時" />
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <Folded title="班表未生效" rows={group.away.map((person) => ({ person, day: { date: `${month}-01`, punches: [] } }))} {...parts} />
    </>
  )
}

/** The label shows on cards only, where the table has no header. */
function MonthCount({ label, value, unit, issue }: { label: string; value: string; unit: "班" | "次" | "小時"; issue?: boolean }) {
  return (
    <td className={styles.count} data-tone={issue ? "issue" : value === "0" && unit !== "班" ? "none" : undefined}>
      <span className={styles.countLabel}>{label} </span>{value}
      {unit === "小時" ? <> <span className={styles.countLabel}>小</span>時</> : <span className={styles.countLabel}> {unit}</span>}
    </td>
  )
}

function StepLink({ href, enabled, label }: { href: string; enabled: boolean; label: "前一天" | "後一天" | "上個月" | "下個月" }) {
  const Icon = label === "前一天" || label === "上個月" ? ChevronLeft : ChevronRight
  const icon = <Icon size={20} aria-hidden="true" />
  return enabled
    ? <Button className={draft.navButton} aria-label={label} render={<PortalLink href={href} scroll={false} prefetch={false} />}>{icon}</Button>
    : <Button className={draft.navButton} aria-label={label} disabled>{icon}</Button>
}

/** Typing passes through other dates on the way, so a day or month opens once the input rests, or at Enter or on leaving it. */
function PeriodInput({ type, value: current, min, max, change }: {
  type: "date" | "month"
  value: string
  min: string
  max: string
  change(value: string): void
}) {
  const [value, setValue] = useState(current)
  const [opened, setOpened] = useState(current)
  const timer = useRef<number>(undefined)
  // The input stays in place, and keeps the focus, while another day opens.
  if (opened !== current) {
    setOpened(current)
    setValue(current)
  }
  const valid = (next: string) => (type === "date" ? validRosterDate(next) : validAttendanceMonth(next)) && next >= min && next <= max
  useEffect(() => () => window.clearTimeout(timer.current), [])

  function go(next: string) {
    window.clearTimeout(timer.current)
    if (valid(next) && next !== current) change(next)
  }

  return (
    <Field className={styles.dayField}>
      <FieldLabel className="sr-only">{type === "date" ? "日期" : "月份"}</FieldLabel>
      <Input className={draft.monthInput} type={type} name={type} min={min} max={max} value={value}
        placeholder={type === "date" ? "YYYY-MM-DD" : "YYYY-MM"}
        onChange={(event) => {
          const next = event.currentTarget.value
          setValue(next)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => go(next), 700)
        }}
        onKeyDown={(event) => { if (event.key === "Enter") go(value) }}
        onBlur={() => { if (valid(value)) go(value); else { window.clearTimeout(timer.current); setValue(current) } }} />
    </Field>
  )
}

function rowIcon({ day }: UnitDayRow): LucideIcon {
  const issues = dayIssues(day)
  if (issues.length) return issues.some((issue) => issue.startsWith("missing")) ? UserX : ClockAlert
  if (day.longLeave || onLeaveThroughout(day.shift)) return CalendarMinus
  if (!day.shift) return CalendarX2
  if (day.shift.kind === "off") return CalendarOff
  return day.shift.phase === "closed" ? UserCheck : Clock3
}

/** One person: the badges say what was judged, the line under them the shift and the punches. */
function PersonCard({ row, withUnit, href }: { row: UnitDayRow; withUnit: boolean; href: string }) {
  const { person, day } = row
  const { shift, punches, date } = day
  const Icon = rowIcon(row)
  const works = shift?.kind === "work"
  const times = works ? shiftTimes(shift, date) : []
  // Ends still to come, being synced or without an account have no time; the badges already say so.
  const points = shift && !onLeaveThroughout(shift)
    ? shiftPoints(shift, date).filter(({ point }) => point.at || point.state === "missing" || point.pendingCaseId) : []
  return (
    <li>
      <article className={`${cards.card} ${styles.card}`}>
        <span className={`${cards.icon} ${styles.icon}`}><Icon size={18} aria-hidden="true" /></span>
        <div className={styles.body}>
          <div className={styles.who}>
            <h3 className={cards.cardTitle}>
              <PortalLink className={cards.cardLink} href={href} prefetch={false}>{person.name}</PortalLink>
            </h3>
            <ul className={cards.badges}>
              {rowBadges(row).map((badge) => <li key={badge.label} className={cards.badge} data-tone={badge.tone}>{badge.label}</li>)}
            </ul>
            <p className={cards.meta}>{withUnit ? person.unit : person.employeeNo}</p>
          </div>
          {works && (
            <p className={cards.meta}>
              {shiftName(shift)}
              {times.map((time, index) => <Fragment key={time}>{index === 0 && " "}<span className={styles.segment}>
                {time}{index < times.length - 1 && "、"}</span></Fragment>)}
            </p>
          )}
          {points.length > 0 ? (
            <p className={styles.punches}>
              {points.map(({ key, label, point }) => (
                <span key={key}>
                  {label} {point.at ? <time dateTime={point.at}>{clock(point.at, date)}</time> : "沒有打卡"}
                  {point.corrected && "（補打卡）"}{point.pendingCaseId && "（補打卡簽核中）"}
                </span>
              ))}
            </p>
          ) : punches.length > 0 && (
            <p className={styles.punches}><span>打卡 {punches.map((punch) => clock(punch.at, date)).join("、")}</span></p>
          )}
        </div>
        <ChevronRight className={cards.chevron} size={22} aria-hidden="true" />
      </article>
    </li>
  )
}
