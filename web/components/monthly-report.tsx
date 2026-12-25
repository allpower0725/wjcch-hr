"use client"

import { Fragment, useMemo, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { ChevronRight, Download, X } from "lucide-react"
import { monthLabel } from "../lib/attendance"
import { leaveTypeLabels } from "../lib/leave-request"
import { codeCount, orderGroups, reportQuery, reportTotals, restOf, serviceNote, shiftColumns, shiftTotal, timeRanges, unrosteredNote,
  type MonthlyReport, type PersonShift, type ReportGroup, type ReportPerson,
  type ShiftColumn, type UnrosteredPerson } from "../lib/monthly-report"
import type { MinuteRange } from "../lib/roster-calendar"
import { shiftTone } from "../lib/roster-view"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback } from "./loading-state"
import { MonthlyReportArt } from "./monthly-report-art"
import { MonthlyReportTabs } from "./monthly-report-tabs"
import { Notice } from "./notice"
import { PeriodNav } from "./period-nav"
import { ShiftChip } from "./shift-chip"
import { UnitSelect } from "./unit-select"
import buttons from "./action-button.module.css"
import cards from "./approval-card-list.module.css"
import maintenance from "./employee-maintenance.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import shared from "./line-binding-admin.module.css"
import tip from "./tip.module.css"
import styles from "./monthly-report.module.css"

gsap.registerPlugin(useGSAP)

type RestColumns = ReturnType<typeof restOf>
type Opened = { person: ReportPerson; unit: string }

/** 月報與月結: how many of each shift everyone has in a month, a table for each unit with the codes over their times. */
export function MonthlyReportBoard({ report }: { report: MonthlyReport }) {
  const { today, month, unitId, units, firstMonth, lastMonth, unrostered } = report
  const groups = useMemo(() => orderGroups(report), [report])
  const totals = useMemo(() => reportTotals(groups), [groups])
  // Every table on the page has the same ones, so they line up from unit to unit.
  const rest = useMemo(() => restOf(groups.flatMap((group) => group.people)), [groups])
  const router = useRouter()
  const [navigating, startNavigation] = useTransition()
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState("")
  const [opened, setOpened] = useState<Opened>()
  const [open, setOpen] = useState(false)
  const invoker = useRef<HTMLElement | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const shown = useRef(month)

  const go = (to: { month?: string; unit?: number | null }) => {
    setDownloadError("")
    startNavigation(() => router.push(`/monthly-report${reportQuery({ month, unit: unitId, today, view: "shifts", ...to })}`, { scroll: false }))
  }

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const settle = { ease: "power2.out", clearProps: "transform,opacity" }
      gsap.from("[data-stat]", { ...settle, y: 8, opacity: 0, duration: 0.34, stagger: 0.07, delay: 0.1 })
      gsap.from("[data-report-art]", {
        ...settle, scale: 0.88, rotation: -4, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
      })
      gsap.from("[data-report-art] [data-art-float]", { ...settle, y: 6, opacity: 0, duration: 0.5, stagger: 0.06, delay: 0.15 })
    })
    return () => media.revert()
  }, { scope: root })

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

  async function download() {
    if (downloading) return
    setDownloading(true)
    setDownloadError("")
    try {
      // The month always goes along: the page may have been open since last month.
      const query = new URLSearchParams({ month, ...(unitId !== null && { unit: String(unitId) }) })
      const response = await fetch(`/api/monthly-report/export?${query}`)
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error ?? "暫時無法匯出班別統計，請稍後再試。")
      }
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1]
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = encoded ? decodeURIComponent(encoded) : `shift-report-${month.replace("-", "")}.xlsx`
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      setDownloadError(error instanceof Error && error.name === "Error" ? error.message : "暫時無法匯出班別統計，請稍後再試。")
    } finally {
      setDownloading(false)
    }
  }

  const figures: [string, number, string][] = [["人數", totals.people, "人"], ["班數", totals.shifts, "班"], ["請假", totals.leave, "天"]]

  return (
    <div ref={root} className={`${shared.layout} ${styles.layout}`}>
      <LoadingFeedback message={downloading ? "正在產生班別統計檔案…" : navigating ? "載入中，請稍候…" : undefined} />

      <section className={`${panel.panel} ${styles.controls}`} aria-label="選擇月份與單位">
        <PeriodNav className={styles.period} label="統計月份" today={today} pending={navigating} unit="month" value={month}
          min={firstMonth} max={lastMonth} select={(value) => go({ month: value })} />
        <div className={styles.unit}>
          <UnitSelect units={units} value={unitId} all="全院" change={(unit) => go({ unit })} />
        </div>
        <Button className={`${buttons.basic} ${styles.export}`} data-tone="primary" data-fill="" focusableWhenDisabled
          disabled={downloading || navigating || !groups.length} onClick={download}>
          <Download size={18} aria-hidden="true" /><span>匯出 Excel</span>
        </Button>
      </section>
      {downloadError && <Notice tone="error" text={downloadError} />}

      <MonthlyReportTabs current="shifts" month={month} unit={unitId} today={today} />

      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="report-month">
        <MonthlyReportArt className={styles.art} />
        <h2 id="report-month" className={styles.monthTitle} data-stat>{monthLabel(month)}</h2>
        <dl className={styles.stats}>
          {figures.map(([label, count, measure]) => (
            <div key={label} data-stat><dt>{label}</dt><dd><span className={styles.number}>{count}</span> {measure}</dd></div>
          ))}
        </dl>
        <p className={styles.note} data-stat>依已生效班表計算</p>
      </section>

      {groups.length === 0 && (
        <div className={cards.empty} data-month-part>
          <EmptyDayArt className={cards.emptyArt} /><p>這個月沒有已生效的班表。</p>
        </div>
      )}
      {groups.map((group) => (
        <UnitTable key={group.unitId} group={group} rest={rest} openPerson={(person, from) => {
          invoker.current = from
          setOpened({ person, unit: group.unit })
          setOpen(true)
        }} />
      ))}
      <Unrostered people={unrostered} />

      <Dialog open={open} presentation="auto" onOpenChange={(next) => { if (!next) setOpen(false) }}>
        <DialogContent className={`${draft.dialog} ${styles.dialog}`} initialFocus="content"
          finalFocus={() => invoker.current?.isConnected ? invoker.current : null}>
          {opened && <PersonDetail {...opened} month={month} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}

const chipTone = (code: string, times: MinuteRange[]) => shiftTone("work", code, times)

/** Each part of a shift stays in one piece where a line breaks. */
function Times({ times }: { times: MinuteRange[] }) {
  const parts = timeRanges(times)
  return parts.map((part, index) => (
    <Fragment key={part}><span className={styles.time}>{part}{index < parts.length - 1 && "、"}</span></Fragment>
  ))
}

/** A code over its column. Its times, and how many shifts had each, show while the pointer rests on it, or once pressed. */
function CodeTimes({ column: { code, times } }: { column: ShiftColumn }) {
  return (
    <Popover openOnHover delay={150} closeDelay={120}>
      <PopoverTrigger className={styles.code}>
        <ShiftChip tone={chipTone(code, times[0].ranges)}>{code}</ShiftChip><span className="sr-only">，查看時段</span>
      </PopoverTrigger>
      <PopoverContent className={`${tip.tip} ${tip.popup} ${styles.codeTimes}`} side="top" sideOffset={8} collisionPadding={12}>
        <PopoverTitle className="sr-only">{code} 的時段</PopoverTitle>
        <ul>
          {times.map(({ ranges, count }) => (
            <li key={timeRanges(ranges).join()}>
              <span><Times times={ranges} /></span>{times.length > 1 && <strong>{count} 班</strong>}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/** A unit's month: a table where it fits, and a card for each person, listing only what they have, where it does not. */
function UnitTable({ group, rest, openPerson }: { group: ReportGroup; rest: RestColumns; openPerson(person: ReportPerson, from: HTMLElement): void }) {
  const { unitId, unit, people } = group
  const columns = shiftColumns(people)
  const title = `report-unit-${unitId}`
  const sum = (count: (person: ReportPerson) => number) => people.reduce((all, person) => all + count(person), 0)
  return (
    <section className={`${panel.panel} ${styles.group}`} aria-labelledby={title} data-month-part>
      <div className={`${cards.heading} ${styles.heading}`}>
        <h2 id={title} className={cards.title}>{unit}</h2>
        <span className={panel.count}>{people.length} 人</span>
      </div>
      <div className={styles.scroller} role="region" aria-labelledby={title} tabIndex={0}>
        <table className={styles.table} aria-labelledby={title}>
          <thead>
            <tr>
              <th scope="col" className={styles.nameColumn}>姓名</th>
              {columns.map((column) => <th key={column.code} scope="col"><CodeTimes column={column} /></th>)}
              <th scope="col" className={styles.total}>合計</th>
              {rest.map(([kind, label]) => <th key={kind} scope="col" className={styles.rest}>{label}</th>)}
            </tr>
          </thead>
          <tbody>
            {people.map((person) => {
              const last = rest.findLast(([kind]) => person[kind].length)?.[0]
              const service = serviceNote(person)
              return (
                <tr key={person.employeeId}>
                  <th scope="row" className={styles.nameColumn}>
                    <button type="button" className={styles.name} aria-haspopup="dialog"
                      onClick={(event) => openPerson(person, event.currentTarget)}>{person.name}</button>
                    {service && <span className={styles.service}>{service}</span>}
                  </th>
                  {columns.map(({ code }) => {
                    const count = codeCount(person, code)
                    const own = person.shifts.filter((shift) => shift.code === code)
                    return (
                      <td key={code} className={styles.shift} data-none={count === 0 || undefined}>
                        {count > 0 && (
                          <span className={styles.cardOnly}>
                            <ShiftChip tone={chipTone(code, own[0].times)}>{code}</ShiftChip>
                            <span className={styles.ownTimes}>
                              {own.map((shift, index) => (
                                <span key={index}><Times times={shift.times} />{own.length > 1 && <span className={styles.time}>（{shift.dates.length} 班）</span>}</span>
                              ))}
                            </span>
                          </span>
                        )}
                        <Count value={count} unit="班" />
                      </td>
                    )
                  })}
                  <td className={styles.total}>
                    <span className={styles.cardOnly}>共 </span>{shiftTotal(person)}<span className={styles.cardOnly}> 班</span>
                  </td>
                  {rest.map(([kind, label]) => (
                    <td key={kind} className={styles.rest} data-none={!person[kind].length || undefined}>
                      <span className={styles.cardOnly}>{label} </span><Count value={person[kind].length} unit="天" />
                      {kind !== last && <span className={styles.cardOnly}>、</span>}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className={styles.nameColumn}>合計</th>
              {columns.map(({ code, count }) => <td key={code}>{count}</td>)}
              <td className={styles.total}>{sum(shiftTotal)}</td>
              {rest.map(([kind]) => <td key={kind} className={styles.rest}><Count value={sum((person) => person[kind].length)} unit="天" /></td>)}
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  )
}

/** The unit shows on cards only: the table's header says what is counted. */
function Count({ value, unit }: { value: number; unit: "班" | "天" }) {
  if (!value) return <><span aria-hidden="true">–</span><span className="sr-only">0</span></>
  return <span className={styles.value}>{value}<span className={styles.cardOnly}> {unit}</span></span>
}

const dayList = (dates: string[]) => dates.map((date) => `${Number(date.slice(8))} 日`)

function DetailRow({ shift }: { shift: PersonShift }) {
  return (
    <li>
      <ShiftChip tone={chipTone(shift.code, shift.times)}>{shift.code}</ShiftChip>
      <span className={styles.detailTimes}><Times times={shift.times} /></span>
      <strong>{shift.dates.length} 班</strong>
      <span className={styles.dates}>{dayList(shift.dates).join("、")}</span>
    </li>
  )
}

/** Someone's month in dates: which days each shift and set of times was, then the days without one. */
function PersonDetail({ person, unit, month }: Opened & { month: string }) {
  const rest = restOf([person]).filter(([kind]) => person[kind].length)
  const about = [unit, person.employeeNo, serviceNote(person)].filter(Boolean).join("・")
  return (
    <div className={`${draft.dialogStack} ${styles.detail}`}>
      <header className={styles.detailHeader}>
        <DialogTitle className={draft.dialogTitle}>{person.name}　{monthLabel(month)}</DialogTitle>
        <span className={panel.count}>{shiftTotal(person)} 班</span>
        <DialogDescription className={styles.about}>{about}</DialogDescription>
      </header>
      <div className={styles.detailBody} role="region" aria-label="班別明細" tabIndex={0}>
        {person.shifts.length > 0 ? (
          <ul className={styles.detailShifts}>{person.shifts.map((shift, index) => <DetailRow key={index} shift={shift} />)}</ul>
        ) : <p className={styles.note}>這個月沒有班。</p>}
        {rest.length > 0 && <p className={styles.detailRest}>{rest.map(([kind, label]) => `${label} ${person[kind].length} 天`).join("、")}</p>}
        {person.leave.length > 0 && (
          <p className={styles.dates}>
            請假日期：{person.leave.map(({ date, types }) =>
              `${dayList([date])[0]}${types.length ? `（${types.map((type) => leaveTypeLabels[type] ?? type).join("、")}）` : ""}`).join("、")}
          </p>
        )}
      </div>
      <div className={styles.detailActions}>
        <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
          <X size={18} aria-hidden="true" /><span>關閉</span>
        </DialogClose>
      </div>
    </div>
  )
}

/** People a zero would misjudge: without a roster nobody knows their shifts. Closed until asked for. */
function Unrostered({ people }: { people: UnrosteredPerson[] }) {
  return people.length > 0 && (
    <section className={`${panel.panel} ${styles.folded}`} aria-label="沒有生效班表" data-month-part>
      <Collapsible>
        <h2 className={maintenance.disclosureHeading}>
          <CollapsibleTrigger className={maintenance.disclosure}>
            <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
            <span className={styles.foldedTitle}>沒有生效班表</span>
            <span className={panel.count}>{people.length} 人</span>
          </CollapsibleTrigger>
        </h2>
        <CollapsiblePanel hiddenUntilFound>
          <ul className={styles.unrostered}>
            {people.map((person) => (
              <li key={person.employeeId}>
                <strong>{person.name}</strong>
                <span>{[person.unit, unrosteredNote(person)].filter(Boolean).join("・")}</span>
              </li>
            ))}
          </ul>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )
}
