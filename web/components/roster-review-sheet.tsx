"use client"

import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/react/dialog"
import { Download, TriangleAlert, X } from "lucide-react"
import { dutyBadge } from "../lib/duty"
import { taipeiStamp } from "../lib/leave-request"
import { leaveDayLabel, longLeaveLabel, longLeaveOn, wholeLeaveOn, type LongLeave } from "../lib/long-leave"
import { rosterMonthLabel, type ReviewMonth } from "../lib/roster-approval"
import { dutyName, monthDates, rangeLabel, rosterDateLabel, rosterShiftFor, segmentRanges } from "../lib/roster-calendar"
import type { RosterEntry, RosterShiftType } from "../lib/roster-draft"
import { sheetReminders, tightNotices } from "../lib/roster-reminders"
import { reviewDetail, reviewSheet, reviewStatus, usedShifts } from "../lib/roster-review"
import { shiftBadge } from "../lib/roster-view"
import {
  blankDates, differences, dutyCounts, dutyNotices, forceText, hasDuty, sameEntry, staffing, unitDays, type SheetCalendar, type SheetPerson,
} from "../lib/unit-sheet"
import { stepCell, type SheetCell } from "../lib/unit-sheet-state"
import { downloadSheet } from "../lib/unit-sheet-xlsx"
import { Notice } from "./notice"
import { ApprovalAction } from "./roster-approval-actions"
import { RosterChanges } from "./roster-changes"
import { SheetReminders, SheetStatusBar, StatusNote } from "./sheet-status"
import { entryTone, ShiftChip } from "./shift-chip"
import { CardFace, nameTag, SheetGrid } from "./unit-sheet-grid"
import buttons from "./action-button.module.css"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import sheetStyles from "./unit-sheet.module.css"
import styles from "./roster-review-sheet.module.css"

const nothing = new Map<never, never>()
const groups = [["work", "班別"], ["duty", "值班"], ["off", "休假"]] as const

/** A unit's roster for one month in 主管簽核, as 全單位排班 shows it: to read, with 退回 beside whoever's roster can go back. */
export function RosterReviewSheet({ overview, calendar, month, today, viewerId, status, statusText, waitingFor }: {
  overview: ReviewMonth
  calendar: SheetCalendar | null
  month: string
  today: string
  viewerId: number
  /** Where the case or the unit's batch stands, and how the page says it. */
  status: string | undefined
  statusText: string | undefined
  /** Whose turn it is to approve. */
  waitingFor?: string
}) {
  const { unit, shifts, before, leaveDays, wholeLeaveDays, rules } = overview
  const longLeaves = overview.longLeaves ?? null
  const { people, rows, reference } = useMemo(() => reviewSheet(overview), [overview])
  const changed = useMemo(() => differences(people, reference, rows, month), [people, reference, rows, month])
  const counts = useMemo(() => staffing(rows, { month, before, longLeaves, wholeLeaveDays }), [rows, month, before, longLeaves, wholeLeaveDays])
  const duties = useMemo(() => hasDuty(shifts, rows.values()) ? dutyCounts(rows, { month, longLeaves, leaveDays }) : undefined,
    [shifts, rows, month, longLeaves, leaveDays])
  // A roster sent is taken as it is; one still being handed in can have its blank days filled.
  const settled = overview.caseId !== null || overview.people.some((person) => person.status === "effective")
  const found = useMemo(() => sheetReminders({ sheet: { month, before, leaveDays, wholeLeaveDays, longLeaves, shifts }, people, rows, rules, settled,
    holidays: calendar ? new Set(calendar.holidays.map((holiday) => holiday.date)) : undefined }),
  [month, before, leaveDays, wholeLeaveDays, longLeaves, shifts, people, rows, rules, settled, calendar])
  const used = useMemo(() => usedShifts(rows, shifts), [rows, shifts])
  const [active, setActive] = useState<SheetCell | undefined>(() =>
    people[0] && { employeeId: people[0].employeeId, date: today.startsWith(`${month}-`) ? today : `${month}-01` })
  const [reading, setReading] = useState<SheetCell>()
  const [exporting, setExporting] = useState(false)
  const [failure, setFailure] = useState("")
  const scroller = useRef<HTMLDivElement>(null)

  const units = useMemo(() => unitDays(rows), [rows])
  const unitNote = units.days > 0 && { title: units.title, detail: `灰底 ${units.days} 天，沿用原單位已生效的班` }
  const blanks = people.reduce((total, person) => total + blankDates(rows.get(person.employeeId)!, person.employeeId, month, longLeaves).length, 0)
  const changedDays = changed.reduce((total, item) => total + item.days.length, 0)
  const sizeText = `${people.length} 人・未排 ${blanks} 格`
  // Once approved, a roster is the one in force itself, and differs from the one it took the place of.
  const against = overview.caseId && overview.people.some((person) => person.status === "effective") ? "前一版班表" : "生效中班表"
  // Only a roster of this unit stays in force meanwhile; what differs may also be another unit's days.
  const standing = reviewStatus(status, overview.changes?.length ?? 0)
  const later = reviewStatus(status, changed.length).force
  const standingDetail = reviewDetail(status, overview.people, waitingFor)
  const changedNote = changed.length > 0 && { title: `和${against}不同`, detail: `橘框 ${changed.length} 人 ${changedDays} 天${later
    ? `，${status === "submitted" ? "" : status === "returned" || status === "withdrawn" ? "重新送出並" : "送出並"}核准後生效` : ""}` }
  const wide = Math.max(1, ...used.filter((shift) => shift.kind !== "duty").map((shift) => shiftBadge(shift, false).length),
    ...(overview.elsewhere ?? []).map((day) => shiftBadge(day, false).length))

  const returns = useMemo(() => new Map(overview.people.map((person) => [person.employeeId, person.returnSubmissionId])), [overview.people])
  const returnable = overview.people.some((person) => person.returnSubmissionId)
  const lead = useCallback((person: SheetPerson) => {
    const submissionId = returns.get(person.employeeId)
    return <span className={styles.lead}>{submissionId && <ApprovalAction request={{ action: "returnMember", submissionId, reason: "" }}
      subject={person.name} facts={[["員工", person.name], ["班表", rosterMonthLabel(month)]]} iconClass={styles.return} />}</span>
  }, [returns, month])

  const cellNode = (cell: SheetCell) => scroller.current?.querySelector<HTMLElement>(
    `[data-person="${cell.employeeId}"] [data-cell="${cell.date}"]`) ?? null
  const cellOf = (target: EventTarget): SheetCell | undefined => {
    const cell = (target as Element).closest<HTMLElement>("[data-cell]")
    const row = cell?.closest<HTMLElement>("[data-person]")
    return cell && row ? { employeeId: Number(row.dataset.person), date: cell.dataset.cell! } : undefined
  }

  /** Opens a day that has anything to tell: a shift, 長假 or a day cleared by the change. */
  function read(cell: SheetCell) {
    setActive(cell)
    if (cellNode(cell)?.hasChildNodes()) setReading(cell)
  }

  function gridKey(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const cell = cellOf(event.target)
    if (!cell) return
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      return read(cell)
    }
    const next = stepCell(event.key, cell, people.map((person) => person.employeeId), monthDates(month))
    if (!next) return
    event.preventDefault()
    setActive(next)
    cellNode(next)?.focus()
  }

  async function exportSheet() {
    if (exporting) return
    setExporting(true)
    setFailure("")
    try {
      await downloadSheet({ sheet: { unit, month, shifts, longLeaves, wholeLeaveDays }, rows, reference, calendar, counts, duties, short: found.short, offGaps: found.offGaps,
        at: taipeiStamp(new Date().toISOString()), people: people.map((person) => ({ person, badge: nameTag(person, units.units.get(person.employeeId))?.text })),
        notes: [statusText, standing.force && forceText, sizeText, changedNote && `${changedNote.title}：${changedNote.detail}`, unitNote && `${unitNote.title}：${unitNote.detail}`, ...found.list.map((item) => item.full)]
          .filter((note) => typeof note === "string") })
    } catch {
      setFailure("暫時無法匯出全單位班表，請稍後再試。")
    } finally {
      setExporting(false)
    }
  }

  return <>
    <section className={`${panel.panel} ${styles.sheet}`} aria-labelledby="review-sheet-title">
      <h2 className="sr-only" id="review-sheet-title">{unit.name}全單位班表</h2>
      <SheetStatusBar unit={unit.name} size={sizeText} status={standing.status} title={standing.status === "live" ? "已生效的班表" : statusText}
        detail={standingDetail} force={standing.force}>
        <SheetReminders list={found.list} />
        {unitNote && <StatusNote tone="blue" icon="unit" {...unitNote} />}
        {changedNote && <StatusNote tone="orange" icon="changed" {...changedNote} />}
      </SheetStatusBar>
      <div className={styles.bar}>
        <div className={styles.legend}>{groups.map(([kind, title]) => {
          const shown = used.filter((shift) => shift.kind === kind)
          return shown.length > 0 && <div key={kind} className={sheetStyles.group}>
            <h3>{title}</h3>
            <ul>{shown.map((shift) => <li key={shift.id} className={`${sheetStyles.card} ${styles.card}`}><CardFace shift={shift} named={kind === "duty" && shown.length > 1} /></li>)}</ul>
          </div>
        })}</div>
        <Button className={`${buttons.basic} ${styles.export}`} data-tone="primary" disabled={exporting} focusableWhenDisabled onClick={() => void exportSheet()}>
          <Download size={18} aria-hidden="true" /><span>匯出 Excel</span></Button>
      </div>
      {failure && <div className={styles.failure}><Notice tone="error" role="alert" text={failure} /></div>}
      <div className={`${sheetStyles.scroller} ${styles.scroller}`} ref={scroller} role="region" aria-label={`${unit.name}全單位班表，可捲動`}
        onClick={(event: MouseEvent) => { const cell = cellOf(event.target); if (cell) read(cell) }} onKeyDown={gridKey}>
        <SheetGrid people={people} rows={rows} reference={reference} month={month} shifts={shifts} longLeaves={longLeaves} problems={nothing}
          calendar={calendar} counts={counts} duties={duties} before={before} leaveDays={leaveDays} wholeLeaveDays={wholeLeaveDays} short={found.short} offGaps={found.offGaps} rules={rules}
          active={active} viewerId={viewerId} wide={wide} lead={returnable ? lead : undefined} readOnly />
      </div>
    </section>
    {changed.length > 0 && <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="review-changes-title">
      <h2 className={approval.title} id="review-changes-title">和{against}不同（{changed.length} 人 {changedDays} 天）</h2>
      <RosterChanges changes={changed} shifts={shifts} />
    </section>}
    {reading && <DayDialog name={people.find((person) => person.employeeId === reading.employeeId)?.name ?? ""} date={reading.date}
      entry={rows.get(reading.employeeId)?.get(reading.date)} before={reference.get(reading.employeeId)?.get(reading.date)}
      away={longLeaveOn(overview.longLeaves, reading.employeeId, reading.date)} onLeave={wholeLeaveOn(wholeLeaveDays, reading.employeeId, reading.date)}
      shifts={shifts}
      notice={dutyNotices(reading.employeeId, rows.get(reading.employeeId)!, { before, leaveDays, shifts }).get(reading.date)?.text}
      close={rules && tightNotices(reading.employeeId, rows.get(reading.employeeId)!, { month, before, longLeaves, wholeLeaveDays }, rules, rules.worked[reading.employeeId]).get(reading.date)}
      finalFocus={() => cellNode(reading)} dismiss={() => setReading(undefined)} />}
  </>
}

/** Someone's day: the shift with its times, 值班 and note, and what the day was where it changes. */
function DayDialog({ name, date, entry, before, away, onLeave, shifts, notice, close, dismiss, finalFocus }: {
  name: string
  date: string
  entry: RosterEntry | undefined
  before: RosterEntry | undefined
  away: LongLeave | undefined
  /** Approved leave takes the whole shift. */
  onLeave: boolean
  shifts: RosterShiftType[]
  /** What to look at about the 值班. */
  notice: string | undefined
  /** Too many shifts in a row, or too close to the next. */
  close: string | undefined
  dismiss(): void
  finalFocus(): HTMLElement | null
}) {
  const duty = (day: RosterEntry | undefined) => day?.duty && <span className={styles.day}>
    <ShiftChip tone="duty">{dutyBadge(dutyName(day.duty, shifts))}</ShiftChip>{dutyName(day.duty, shifts)}　{rangeLabel(day.duty)}</span>
  return (
    <Dialog open presentation="auto" onOpenChange={(open) => { if (!open) dismiss() }}>
      <DialogContent className={approval.dialog} initialFocus="content" finalFocus={finalFocus}>
        <DialogTitle className={styles.dayTitle}>{name} {rosterDateLabel(date)}</DialogTitle>
        <dl className={styles.facts}>
          {away && <div><dt>請假</dt><dd>{longLeaveLabel(away)}</dd></div>}
          {(entry || !away) && <div><dt>班別</dt><dd><DayShift entry={entry} shifts={shifts} onLeave={onLeave && !away} />{close && <span className={styles.notice}>
            <TriangleAlert size={18} aria-hidden="true" />{close}</span>}</dd></div>}
          {!sameEntry(entry, before) && <div><dt>原班表</dt><dd><DayShift entry={before} shifts={shifts} />{duty(before)}
            {before?.note && <span className={styles.was}>{before.note}</span>}</dd></div>}
          {entry?.duty && <div><dt>值班</dt><dd>{duty(entry)}{notice && <span className={styles.notice}>
            <TriangleAlert size={18} aria-hidden="true" />{notice}</span>}</dd></div>}
          {entry?.note && <div><dt>備註</dt><dd>{entry.note}</dd></div>}
        </dl>
        <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral"><X size={17} aria-hidden="true" /><span>關閉</span></DialogClose>
      </DialogContent>
    </Dialog>
  )
}

function DayShift({ entry, shifts, onLeave }: { entry: RosterEntry | undefined; shifts: RosterShiftType[]; onLeave?: boolean }) {
  if (!entry) return <span className={styles.was}>未排</span>
  return <span className={styles.day}><ShiftChip tone={entryTone(entry)}>{shiftBadge(entry, false)}</ShiftChip>
    {entry.kind === "work" ? segmentRanges(entry.segments).map(rangeLabel).join("、") : rosterShiftFor(entry, shifts)?.name ?? entry.code}
    {entry.unit && <span className={styles.was}>{entry.unit}</span>}
    {onLeave && entry.kind === "work" && <ShiftChip tone="away">{leaveDayLabel}</ShiftChip>}</span>
}
