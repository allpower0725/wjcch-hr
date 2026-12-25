"use client"

import { useEffect, useRef, useState, useTransition, type ComponentProps, type CSSProperties, type MouseEvent } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip"
import { ArrowLeft, Check, ChevronDown, ChevronRight } from "lucide-react"
import { monthLabel } from "../lib/attendance"
import { buildChart, chartLevel, hoursText, metricTabs, valueText, type ChartReport, type ChartRow, type ChartSort,
  type ReportChart } from "../lib/monthly-charts"
import { parseReportQuery, reportQuery, type ReportMetric, type ReportQuery } from "../lib/monthly-report"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback } from "./loading-state"
import { MonthlyReportArt } from "./monthly-report-art"
import { MonthlyReportTabs } from "./monthly-report-tabs"
import { PeriodNav } from "./period-nav"
import { UnitSelect } from "./unit-select"
import buttons from "./action-button.module.css"
import tabs from "./approval-type-tabs.module.css"
import cards from "./approval-card-list.module.css"
import maintenance from "./employee-maintenance.module.css"
import panel from "./roster-workspace.module.css"
import shared from "./line-binding-admin.module.css"
import tip from "./tip.module.css"
import page from "./monthly-report.module.css"
import styles from "./monthly-charts.module.css"

gsap.registerPlugin(useGSAP)

type Place = Pick<ReportQuery, "unit" | "metric" | "members">

/**
 * 統計圖表: a month's hours, lateness, overtime and remaining leave, a bar for each unit, and for each of its people once
 * the unit is pressed. Everyone's numbers come with the page, so only another month asks the server again; what is shown
 * stays in the address, so going back and reloading return to it.
 */
export function MonthlyChartsBoard({ report, calendarHours }: { report: ChartReport; calendarHours?: number }) {
  const { today, month, units, firstMonth, lastMonth } = report
  const query = parseReportQuery(Object.fromEntries(useSearchParams()), today)
  const place: Place = { unit: query?.unit ?? null, metric: query?.metric ?? "hours", members: query?.members ?? null }
  const { unit, metric } = place
  const level = chartLevel(units, place)
  const members = "members" in level ? level.members : null
  const [picked, setSort] = useState<ChartSort>("high")
  const sort = picked === "comp" && metric !== "balance" ? "high" : picked
  const chart = buildChart(report, { metric, level, sort, calendarMinutes: calendarHours === undefined ? undefined : calendarHours * 60 })
  const router = useRouter()
  const [navigating, startNavigation] = useTransition()
  const root = useRef<HTMLDivElement>(null)
  const shown = useRef(month)

  const address = (to: Partial<Place & { month: string }>) => `/monthly-report${reportQuery({ month, ...place, today, ...to })}`
  const show = (to: Partial<Place>) => window.history.pushState(null, "", address(to))
  // What a unit was pressed in, to go back to: the unit picked, or the whole hospital.
  const wider = place.members !== null && members === place.members ? unit : null
  const widerName = units.find((item) => item.id === wider)?.name ?? "全院"

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const settle = { ease: "power2.out", clearProps: "transform,opacity" }
      gsap.from("[data-stat]", { ...settle, y: 8, opacity: 0, duration: 0.34, stagger: 0.07, delay: 0.1 })
      gsap.from("[data-report-art]", {
        ...settle, scale: 0.88, rotation: -4, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
      })
    })
    return () => media.revert()
  }, { scope: root })

  // The bars grow from the axis whenever they start to measure something else.
  useGSAP(() => {
    if (!root.current?.querySelector("[data-bar]")) return
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-bar]", { scaleX: 0, transformOrigin: "0 50%", duration: 0.5, stagger: { amount: 0.18 }, ease: "power3.out", clearProps: "transform" })
      gsap.from("[data-value]", { opacity: 0, duration: 0.3, delay: 0.22, stagger: { amount: 0.18 }, clearProps: "opacity" })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [metric, members, unit, month], revertOnUpdate: true })

  // Another month slides in from the side it lies on.
  useGSAP(() => {
    const last = shown.current
    if (last === month) return
    shown.current = month
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-month-part]", {
        x: month > last ? 18 : -18, opacity: 0, duration: 0.34, stagger: 0.04, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [month], revertOnUpdate: true })

  // The row or button pressed is gone at the other level: the focus goes to the heading, or back to the unit's row.
  const before = useRef(members)
  useEffect(() => {
    const left = before.current
    before.current = members
    const title = root.current?.querySelector<HTMLElement>("[data-chart-title]")
    if (left === members || ![document.body, title].includes(document.activeElement as HTMLElement)) return
    const row = members === null ? root.current?.querySelector<HTMLElement>(`[data-row="${left}"]`) : null
    ;(row ?? title)?.focus()
  }, [members])

  return (
    <div ref={root} className={`${shared.layout} ${page.layout}`}>
      <LoadingFeedback message={navigating ? "載入中，請稍候…" : undefined} />

      <section className={`${panel.panel} ${page.controls}`} aria-label="選擇月份與單位">
        <PeriodNav className={page.period} label="統計月份" today={today} pending={navigating} unit="month" value={month}
          min={firstMonth} max={lastMonth}
          select={(value) => startNavigation(() => router.push(address({ month: value }), { scroll: false }))} />
        <div className={page.unit}>
          <UnitSelect units={units} value={members ?? unit} all="全院" change={(next) => show({ unit: next, members: null })} />
        </div>
      </section>

      <MonthlyReportTabs current="charts" month={month} unit={members ?? unit} today={today} />

      <section className={`${panel.panel} ${page.hero}`} aria-labelledby="report-month">
        <MonthlyReportArt className={page.art} />
        <h2 id="report-month" className={page.monthTitle} data-stat>{metric === "balance" ? `截至 ${dayLabel(today)}` : monthLabel(month)}</h2>
        {chart.summary.length > 0 && (
          <dl className={page.stats}>
            {chart.summary.map(({ label, value, unit: measure }) => (
              <div key={label} data-stat><dt>{label}</dt><dd><span className={page.number}>{value}</span> {measure}</dd></div>
            ))}
          </dl>
        )}
      </section>

      <section className={`${panel.panel} ${styles.card}`} aria-labelledby="chart-title">
        <nav className={styles.metrics} aria-label="圖表項目">
          {metricTabs.map(([key, label]) => (
            <LocalLink key={key} href={address({ metric: key })} open={() => show({ metric: key })}
              className={`${buttons.basic} ${tabs.tab}`} data-tone={key === metric ? "primary" : "neutral"}
              aria-current={key === metric ? "page" : undefined}>{label}</LocalLink>
          ))}
        </nav>
        <div className={styles.body} data-month-part>
          <div className={styles.heading}>
            {members !== null && (
              <LocalLink href={address(wider === null ? { unit: null, members: null } : { members: null })}
                open={() => show(wider === null ? { unit: null, members: null } : { members: null })}
                className={buttons.basic} data-tone="neutral">
                <ArrowLeft size={18} aria-hidden="true" /><span>{widerName}單位</span>
              </LocalLink>
            )}
            <h2 id="chart-title" className={styles.title} tabIndex={-1} data-chart-title>{chart.title}</h2>
            <span className={panel.count}>{chart.count}</span>
            <SortSelect metric={metric} members={members !== null} value={sort} change={setSort} />
          </div>
          <p className={page.note}>{chart.rule}</p>
          {chart.rows.length > 0 ? (
            <Plot chart={chart} metric={metric} member={members !== null}
              href={(id) => address({ members: id })} drill={(id) => show({ members: id })} />
          ) : <div className={cards.empty}><EmptyDayArt className={cards.emptyArt} /><p>{chart.empty}</p></div>}
          <LeftOutList chart={chart} />
        </div>
      </section>
    </div>
  )
}

const dayLabel = (date: string) => `${Number(date.slice(0, 4))} 年 ${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日`

/** A link to another part of the page itself: a plain press changes it in place, anything else follows the address. */
function LocalLink({ open, ...props }: ComponentProps<"a"> & { href: string; open(): void }) {
  return (
    <a {...props} onClick={(event: MouseEvent<HTMLAnchorElement>) => {
      props.onClick?.(event)
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      open()
    }} />
  )
}

function SortSelect({ metric, members, value, change }: { metric: ReportMetric; members: boolean; value: ChartSort; change(sort: ChartSort): void }) {
  const items: { value: ChartSort; label: string }[] = [
    ...metric === "balance" ? [{ value: "high" as const, label: "特休多到少" }, { value: "comp" as const, label: "補休多到少" }]
      : [{ value: "high" as const, label: "由高到低" }],
    { value: "order", label: members ? "員工編號" : "單位順序" },
  ]
  return (
    <Select items={items} value={value} presentation="auto" onValueChange={(next) => { if (next) change(next as ChartSort) }}>
      <div className={styles.sort}>
        <SelectLabel className={styles.sortLabel}>排序</SelectLabel>
        <SelectTrigger className={panel.trigger}>
          <SelectValue className={panel.triggerValue}>{() => items.find((item) => item.value === value)?.label}</SelectValue>
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
      </div>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => (
          <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
            <span className={panel.value}>{item.label}</span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** How far along the axis something lies. */
const at = (minutes: number, end: number) => ({ "--at": `${Math.min(Math.max(minutes / end, 0), 1) * 100}%` }) as CSSProperties

/** The numbers a short axis has no room for: every other one, and the one the last with its unit would run into. */
const crowded = (index: number, last: number) => last > 3 && index < last && (index % 2 === 1 || index === last - 1)

/** The bars under one axis. The axis and its lines are for the eye: every row says its own value, the summary the rest. */
function Plot({ chart, metric, member, href, drill }: {
  chart: ReportChart
  metric: ReportMetric
  member: boolean
  href(id: number): string
  drill(id: number): void
}) {
  const { ticks, unit, references, rows, legend } = chart
  const end = ticks[ticks.length - 1]
  const split = metric === "balance"
  const axis = (
    <span className={styles.scale}>
      {ticks.map((tick, index) => (
        <span key={tick} className={styles.tick} style={at(tick, end)} data-crowded={crowded(index, ticks.length - 1) || undefined}>
          {unit === "分鐘" ? tick : hoursText(tick)}{index === ticks.length - 1 && ` ${unit}`}
        </span>
      ))}
    </span>
  )
  return (
    <div className={styles.plot} data-split={split || undefined}>
      {legend.length > 0 && (
        <ul className={styles.legend} aria-label="圖例">
          {legend.map(({ series, label }) => <li key={label}><i data-series={series} aria-hidden="true" />{label}</li>)}
        </ul>
      )}
      <div aria-hidden="true">
        {references.map(({ kind, label, minutes }) => (
          <div key={kind} className={styles.referenceRow}>
            <span className={styles.scale}>
              <span className={styles.reference} style={at(minutes, end)} data-kind={kind}
                data-edge={minutes / end > 0.8 ? "end" : minutes / end < 0.15 ? "start" : undefined}>{label}</span>
            </span>
          </div>
        ))}
        {split && <div className={`${styles.axis} ${styles.names}`}><span>特休</span><span>補休</span></div>}
        <div className={styles.axis}>{axis}{split && axis}</div>
      </div>
      <ol className={styles.rows}>
        {rows.map((row) => (
          <li key={row.id}>
            <Row row={row} member={member} href={href(row.id)} drill={() => drill(row.id)}>
              <span className={styles.who}>
                <strong>{row.name}</strong>
                {row.hourly && <span className={styles.tag}>計時</span>}
                {row.note && <span className={styles.about}>{row.note}</span>}
              </span>
              {split
                ? row.bars.map((bar) => <Track key={bar.series} bars={[bar]} value={bar.minutes} label={bar.label} chart={chart} />)
                : <Track bars={row.bars} value={row.value} chart={chart} />}
              {!member && <ChevronRight className={styles.go} size={18} aria-hidden="true" />}
            </Row>
          </li>
        ))}
      </ol>
    </div>
  )
}

/** One bar, or its parts one after another, with the value at its end. */
function Track({ bars, value, label, chart: { ticks, unit, references } }: {
  bars: ChartRow["bars"]
  value: number | null
  label?: string
  chart: ReportChart
}) {
  const end = ticks[ticks.length - 1]
  return (
    <span className={styles.track}>
      {ticks.map((tick) => <span key={tick} className={styles.grid} style={at(tick, end)} data-zero={tick === 0 || undefined} />)}
      {references.map(({ kind, minutes }) => <span key={kind} className={styles.line} style={at(minutes, end)} data-kind={kind} />)}
      {value !== null && (
        <span className={styles.bar} style={at(value, end)} data-bar>
          {bars.map(({ series, minutes }) => minutes !== null && minutes > 0 && <i key={series} data-series={series} style={{ flexGrow: minutes }} />)}
        </span>
      )}
      <span className={styles.value} style={at(value ?? 0, end)} data-unset={value === null || undefined} data-value>
        {label && <span className={styles.series}>{label}</span>}
        <span>{value === null ? "未設定" : valueText(value, unit)}</span>
      </span>
    </span>
  )
}

function Detail({ row }: { row: ChartRow }) {
  return row.detail.map(([label, value]) => <span key={label} className={styles.detail}><span>{label}</span><strong>{value}</strong></span>)
}

/** A unit leads to its people, its numbers showing on hover and focus. A person's show on hover, or once pressed. */
function Row({ row, member, href, drill, children }: ComponentProps<"span"> & { row: ChartRow; member: boolean; href: string; drill(): void }) {
  const content = `${tip.tip} ${tip.popup} ${styles.tip}`
  if (member) {
    if (!row.detail.length) return <span className={styles.row}>{children}</span>
    return (
      <Popover openOnHover delay={150} closeDelay={120}>
        <PopoverTrigger className={styles.row} data-row={row.id}>{children}</PopoverTrigger>
        <PopoverContent className={content} side="bottom" sideOffset={8} collisionPadding={12}>
          <PopoverTitle className={styles.tipTitle}>{row.name}</PopoverTitle>
          <Detail row={row} />
        </PopoverContent>
      </Popover>
    )
  }
  return (
    <Tooltip delay={150}>
      <TooltipTrigger render={<LocalLink href={href} open={drill} />} className={styles.row} data-row={row.id}>{children}</TooltipTrigger>
      <TooltipContent className={content} side="bottom" sideOffset={8} collisionPadding={12}>
        <span className={styles.tipTitle}>{row.name}</span>
        <Detail row={row} />
      </TooltipContent>
    </Tooltip>
  )
}

/** Those a bar of zero would misjudge, by name and reason. Closed until asked for. */
function LeftOutList({ chart: { leftOut, leftOutTitle, leftOutCount } }: { chart: ReportChart }) {
  return leftOut.length > 0 && (
    <Collapsible className={styles.leftOut}>
      <h3 className={maintenance.disclosureHeading}>
        <CollapsibleTrigger className={maintenance.disclosure}>
          <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
          <span className={page.foldedTitle}>{leftOutTitle}</span>
          <span className={panel.count}>{leftOutCount}</span>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel hiddenUntilFound>
        <ul className={page.unrostered}>
          {leftOut.map(({ id, name, reason }) => <li key={id}><strong>{name}</strong>{reason && <span>{reason}</span>}</li>)}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  )
}
