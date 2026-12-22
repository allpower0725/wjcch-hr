"use client"

import { Fragment, useEffect, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { CalendarMinus, CalendarOff, CalendarX2, ChevronLeft, ChevronRight, ClockAlert, Clock3, UserCheck, UserX,
  type LucideIcon } from "lucide-react"
import { clock, dayIssues, dayLabel, onLeaveThroughout, shiftName, shiftPoints, shiftTimes } from "../lib/attendance"
import { rosterTime } from "../lib/punch-roster"
import { offsetDate } from "../lib/roster-calendar"
import { validRosterDate } from "../lib/roster-draft"
import { dayHeadline, dayRange, earliestSync, groupDay, rowBadges, unitAttendanceHref, type UnitAttendance,
  type UnitDayRow } from "../lib/unit-attendance"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { AllWellArt, UnitAttendanceArt } from "./unit-attendance-art"
import { UnitSelect } from "./unit-select"
import cards from "./approval-card-list.module.css"
import draft from "./roster-draft.module.css"
import maintenance from "./employee-maintenance.module.css"
import panel from "./roster-workspace.module.css"
import shared from "./line-binding-admin.module.css"
import styles from "./unit-attendance.module.css"

gsap.registerPlugin(useGSAP)

/** 單位出勤, one day: who needs a look first, then who else works, then who is away. Each person opens their own month. */
export function UnitAttendanceDay({ data }: { data: UnitAttendance }) {
  const { first: date, today, unitId: unit, units, people } = data
  const router = useRouter()
  const [navigating, startNavigation] = useTransition()
  const root = useRef<HTMLDivElement>(null)
  const shown = useRef(date)
  const day = groupDay(people, date)
  const { counts } = day
  const { min, max } = dayRange(data)
  const previous = offsetDate(date, -1)
  const next = offsetDate(date, 1)
  const synced = earliestSync(people)
  const relative = dayHeadline(date, today)
  // Today stays out of the address, so the page opened again tomorrow shows tomorrow.
  const href = (to: { unit?: number | null; date?: string; person?: number }) => {
    const target = { unit, date, ...to }
    return unitAttendanceHref({ ...target, date: target.date === today ? undefined : target.date })
  }
  const open = (to: { unit?: number | null; date?: string }) => startNavigation(() => router.push(href(to), { scroll: false }))
  const severalUnits = units.length > 1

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

  // Another day slides in from the side it lies on.
  useGSAP(() => {
    if (shown.current === date) return
    const from = date > shown.current ? 18 : -18
    shown.current = date
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-day-part]", {
        x: from, opacity: 0, duration: 0.34, stagger: 0.05, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [date], revertOnUpdate: true })

  const list = (rows: UnitDayRow[]) => (
    <ul className={styles.people}>
      {rows.map((row) => (
        <PersonCard key={row.person.employeeId} row={row} withUnit={severalUnits} href={href({ person: row.person.employeeId })} />
      ))}
    </ul>
  )

  return (
    <div ref={root} className={`${shared.layout} ${styles.layout}`}>
      <LoadingFeedback message={navigating ? "載入中，請稍候…" : undefined} />

      <section className={`${panel.panel} ${styles.controls}`} aria-label="選擇單位與日期">
        {severalUnits && (
          <div className={styles.unit}>
            <UnitSelect units={units} value={unit} all="全部所轄單位" change={(value) => open({ unit: value })} />
          </div>
        )}
        <div className={styles.dayNav}>
          <DayLink href={href({ date: previous })} enabled={previous >= min} label="前一天" />
          <DayInput date={date} min={min} max={max} change={(value) => open({ date: value })} />
          <DayLink href={href({ date: next })} enabled={next <= max} label="後一天" />
        </div>
      </section>

      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="unit-day">
        <div className={styles.heroHead} data-day-part>
          <h2 id="unit-day" className={styles.day} data-stat>{relative && <span>{relative} </span>}{dayLabel(date)}</h2>
          <p className={styles.headline} data-stat>需留意 <span className={styles.big}>{counts.attention}</span> 人</p>
          <p className={styles.breakdown} data-stat>
            {([["缺卡", counts.missing], ["遲到", counts.late], ["早退", counts.early]] as const).map(([label, count]) =>
              <span key={label} data-tone={count ? "issue" : undefined}>{label} {count} 次</span>)}
          </p>
        </div>
        <UnitAttendanceArt className={styles.art} />
        <dl className={styles.stats} data-day-part>
          <div data-stat><dt>上班</dt><dd>{counts.working} 人</dd></div>
          <div data-stat><dt>休假與請假</dt><dd>{counts.off} 人</dd></div>
          <div data-stat><dt>班表未生效</dt><dd>{counts.unrostered} 人</dd></div>
        </dl>
        {synced && <p className={styles.note}>打卡資料更新至 <time dateTime={synced}>{rosterTime(synced)}</time>。</p>}
      </section>

      {people.length === 0 ? (
        <div className={cards.empty}><EmptyDayArt className={cards.emptyArt} /><p>這個範圍目前沒有同仁。</p></div>
      ) : (
        <>
          {/* A day still to come has nothing to judge, only who works. */}
          {date <= today && (
            <section className={`${panel.panel} ${cards.section}`} aria-labelledby="unit-attention" data-day-part>
              <Heading id="unit-attention" title="需留意" count={counts.attention} />
              {day.attention.length ? list(day.attention)
                : <div className={cards.empty}><AllWellArt className={cards.emptyArt} /><p>目前沒有需留意的同仁。</p></div>}
            </section>
          )}
          {day.working.length > 0 && (
            <section className={`${panel.panel} ${cards.section}`} aria-labelledby="unit-working" data-day-part>
              <Heading id="unit-working" title={day.attention.length ? "其他上班同仁" : "上班同仁"} count={day.working.length} />
              {list(day.working)}
            </section>
          )}
          {day.away.length > 0 && (
            <section className={panel.panel} aria-label="休假、請假與班表未生效" data-day-part>
              <Collapsible>
                <h2 className={maintenance.disclosureHeading}>
                  <CollapsibleTrigger className={maintenance.disclosure}>
                    <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
                    <span className={styles.awayTitle}>休假、請假與班表未生效</span>
                    <span className={panel.count}>{day.away.length} 人</span>
                  </CollapsibleTrigger>
                </h2>
                <CollapsiblePanel hiddenUntilFound>
                  {/* The space above stays inside the panel, so a closed one is hidden until found. */}
                  <div className={styles.panelBody}>{list(day.away)}</div>
                </CollapsiblePanel>
              </Collapsible>
            </section>
          )}
        </>
      )}
    </div>
  )
}

function Heading({ id, title, count }: { id: string; title: string; count: number }) {
  return (
    <div className={cards.heading}>
      <h2 id={id} className={cards.title}>{title}</h2>
      <span className={panel.count}>{count} 人</span>
    </div>
  )
}

function DayLink({ href, enabled, label }: { href: string; enabled: boolean; label: "前一天" | "後一天" }) {
  const Icon = label === "前一天" ? ChevronLeft : ChevronRight
  const icon = <Icon size={20} aria-hidden="true" />
  return enabled
    ? <Button className={draft.navButton} aria-label={label} render={<PortalLink href={href} scroll={false} prefetch={false} />}>{icon}</Button>
    : <Button className={draft.navButton} aria-label={label} disabled>{icon}</Button>
}

/** Typing passes through other dates on the way, so a day opens once the input rests, or at Enter or on leaving it. */
function DayInput({ date, min, max, change }: { date: string; min: string; max: string; change(date: string): void }) {
  const [value, setValue] = useState(date)
  const [opened, setOpened] = useState(date)
  const timer = useRef<number>(undefined)
  // The input stays in place, and keeps the focus, while another day opens.
  if (opened !== date) {
    setOpened(date)
    setValue(date)
  }
  const valid = (next: string) => validRosterDate(next) && next >= min && next <= max
  useEffect(() => () => window.clearTimeout(timer.current), [])

  function go(next: string) {
    window.clearTimeout(timer.current)
    if (valid(next) && next !== date) change(next)
  }

  return (
    <Field className={styles.dayField}>
      <FieldLabel className="sr-only">日期</FieldLabel>
      <Input className={draft.monthInput} type="date" name="date" min={min} max={max} value={value} placeholder="YYYY-MM-DD"
        onChange={(event) => {
          const next = event.currentTarget.value
          setValue(next)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => go(next), 700)
        }}
        onKeyDown={(event) => { if (event.key === "Enter") go(value) }}
        onBlur={() => { if (valid(value)) go(value); else { window.clearTimeout(timer.current); setValue(date) } }} />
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

/** One person: the badges say what was judged, the lines under them the shift and the punches. */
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
        <span className={cards.icon}><Icon size={20} aria-hidden="true" /></span>
        <div className={cards.body}>
          <div className={styles.who}>
            <h3 className={cards.cardTitle}>
              <PortalLink className={cards.cardLink} href={href} prefetch={false}>{person.name}</PortalLink>
            </h3>
            <ul className={cards.badges}>
              {rowBadges(row).map((badge) => <li key={badge.label} className={cards.badge} data-tone={badge.tone}>{badge.label}</li>)}
            </ul>
          </div>
          <p className={cards.meta}>
            {withUnit ? person.unit : !works && person.employeeNo}
            {withUnit && works && "・"}
            {works && shiftName(shift)}
            {times.map((time, index) => <Fragment key={time}>{index === 0 && " "}<span className={styles.segment}>
              {time}{index < times.length - 1 && "、"}</span></Fragment>)}
          </p>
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
