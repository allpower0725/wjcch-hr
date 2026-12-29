import { memo, type CSSProperties, type ReactNode } from "react"
import { daysOffGapText } from "../lib/auto-roster-plan"
import { dutyBadge, dutyTimes, withDuty } from "../lib/duty"
import { dateWeekday, dutyName, monthDates, rosterDateLabel, rosterShiftFor, segmentRanges, shortRange, weekdayName } from "../lib/roster-calendar"
import type { RosterEntry, RosterShiftType } from "../lib/roster-draft"
import { tightNotices, type SheetRules } from "../lib/roster-reminders"
import { leaveDayLabel, longLeaveLabel, longLeaveOn, wholeLeaveOn, type LongLeave } from "../lib/long-leave"
import { shiftBadge } from "../lib/roster-view"
import {
  adjustedTimes, dutyNotices, hourNumber, personTotals, sameEntry, staffingSpans, unitDays,
  type dutyCounts, type SheetCalendar, type SheetPerson, type SheetProblem, type SheetRow, type UnitSheet,
} from "../lib/unit-sheet"
import type { SheetCell } from "../lib/unit-sheet-state"
import { entryTone, ShiftChip, shiftTimes, typeTone } from "./shift-chip"
import chips from "./shift-chip.module.css"
import styles from "./unit-sheet.module.css"

const badges = {
  none: { text: "未送", title: "還沒送出班表" },
  returned: { text: "退回", title: "已請本人調整" },
  updated: { text: "更新", title: "您儲存後，這位同仁的班表已更新，請核對" },
  swapped: { text: "調班", title: "送出後有調班或代班核准，請核對" },
}
export const badgeOf = (person: SheetPerson) => person.notice ? badges[person.notice]
  : person.source !== "none" || person.status === "leave" ? undefined : person.status === "returned" ? badges.returned : badges.none

/** What stands beside a name. 未送 gives its place to the unit whose days the person still has. */
export function nameTag(person: SheetPerson, units: string[] | undefined): { text: string; title: string; unit?: boolean } | undefined {
  const badge = badgeOf(person)
  if (!units || badge && badge !== badges.none) return badge
  return { text: units.join("、"), title: `灰底是${units.join("、")}已生效的班`, unit: true }
}

/** What a cell reads aloud: 林佳穎 3/3（三），D 班，時段 08–12、13:30–17:30; of another unit, 門診組的 D 班，時段 08–16. */
export function cellSummary(entry: RosterEntry | undefined, shifts: RosterShiftType[]) {
  if (!entry) return "未排"
  const times = entry.unit && entry.kind === "work" ? segmentRanges(entry.segments) : adjustedTimes(entry, shifts)
  const name = entry.unit && entry.kind === "work" ? ` ${entry.code} 班` : rosterShiftFor(entry, shifts)?.name ?? entry.code
  return `${entry.unit ? `${entry.unit}的` : ""}${name}${times ? `，時段 ${times.map(shortRange).join("、")}` : ""}${
    entry.duty ? `，加排${dutyName(entry.duty, shifts)}` : ""}${entry.note ? `，備註 ${entry.note}` : ""}`
}

/** What a card says of a shift: its code on its colour, then its times, or the name of a day off. */
export function CardFace({ shift, named }: { shift: RosterShiftType; named?: boolean }) {
  const duty = shift.kind === "duty"
  const times = shift.kind === "off" || !shift.defaults.length ? undefined : duty ? dutyTimes(shift.defaults[0]) : shiftTimes(shift.defaults)
  return <>
    <span data-face=""><ShiftChip tone={typeTone(shift)}>{duty ? dutyBadge(shift.name) : shiftBadge(shift, false)}</ShiftChip></span>
    <span className={times && !named ? "sr-only" : undefined}>{shift.name}</span>
    {times && <span className={styles.cardTimes}>{times}</span>}
  </>
}

/** 人員 × 日期, with each day's staffing under it. Pointer and keyboard work is done by the board, which finds a cell by its data. */
export function SheetGrid({ people, rows, reference, month, shifts, longLeaves, problems, calendar, counts, duties, before, leaveDays, wholeLeaveDays, short, offGaps, rules, active, viewerId, wide, lead, readOnly }: {
  people: SheetPerson[]
  rows: ReadonlyMap<number, SheetRow>
  /** What a changed cell differs from. */
  reference: ReadonlyMap<number, SheetRow>
  month: string
  shifts: RosterShiftType[]
  longLeaves: LongLeave[] | null
  problems: ReadonlyMap<number, SheetProblem[]>
  calendar: SheetCalendar | null
  counts: number[][]
  /** How often each person has 值班 and how many have it each day; without it the sheet shows nothing of 值班. */
  duties: ReturnType<typeof dutyCounts> | undefined
  before: UnitSheet["before"]
  leaveDays: UnitSheet["leaveDays"]
  wholeLeaveDays: UnitSheet["wholeLeaveDays"]
  /** What is short, by the place of the span and the date. */
  short: ReadonlyMap<string, string>
  /** The days off someone has too few, below zero, or 自動排班 gave them beyond the target. */
  offGaps: ReadonlyMap<number, number>
  /** Marks shifts too many in a row or too close to each other. */
  rules?: SheetRules
  active: SheetCell | undefined
  viewerId: number
  /** The longest code a cell has to hold, in characters. */
  wide: number
  /** What stands before each name: a handle to move the person, or 退回. */
  lead?: (person: SheetPerson, place: number) => ReactNode
  /** Days open to be read, not changed. */
  readOnly?: boolean
}) {
  const dates = monthDates(month)
  const sums = duties ? 5 : 4
  const holidays = new Map(calendar?.holidays.map((holiday) => [holiday.date, holiday.title]))
  const kind = (date: string) => holidays.has(date) ? "holiday" : dateWeekday(date) % 6 === 0 ? "weekend" : undefined
  return (
    <table className={styles.grid} role="grid" aria-rowcount={people.length + (duties ? 5 : 4)} aria-colcount={dates.length + 1 + sums}
      data-duty={duties ? "" : undefined} data-lead={lead ? "" : undefined} aria-readonly={readOnly || undefined}
      style={{ "--days": dates.length, "--code": wide } as CSSProperties}>
      <caption className="sr-only">全單位班表，方向鍵移動，{readOnly ? "Enter 查看當天明細" : "Enter 排入選取的班別或微調時段，Delete 清除"}</caption>
      <colgroup><col className={styles.nameColumn} />{dates.map((date) => <col key={date} />)}<col className={styles.sumColumn} span={sums} /></colgroup>
      <thead><tr>
        <th scope="col" className={styles.name}>人員</th>
        {dates.map((date) => <th scope="col" key={date} data-day={kind(date)} data-date={date} title={holidays.get(date)}>
          {Number(date.slice(8))}<span>{weekdayName(date)}</span>{holidays.has(date) && <span className="sr-only">{holidays.get(date)}</span>}</th>)}
        <th scope="col" className={styles.sum}>休假<span>天</span></th>
        <th scope="col" className={styles.sum}>工時<span>小時</span></th>
        {duties && <th scope="col" className={styles.sum}>值班<span>次</span></th>}
        <th scope="col" className={styles.sum}>特休<span>小時</span></th>
        <th scope="col" className={styles.sum}>補休<span>小時</span></th>
      </tr></thead>
      <tbody>{people.map((person, index) => (
        <PersonRow key={person.employeeId} person={person} place={index + 1} row={rows.get(person.employeeId)!}
          reference={reference.get(person.employeeId)} month={month} shifts={shifts} longLeaves={longLeaves} calendar={calendar}
          problems={problems.get(person.employeeId)} offGap={offGaps.get(person.employeeId)} rules={rules} own={person.employeeId === viewerId}
          duties={duties?.people.get(person.employeeId)} before={before} leaveDays={leaveDays} wholeLeaveDays={wholeLeaveDays} lead={lead}
          activeDate={active?.employeeId === person.employeeId ? active.date : undefined} />
      ))}</tbody>
      <tfoot>{staffingSpans.map((span, index) => (
        <tr key={span.label}>
          <th scope="row" className={styles.name}>{span.label}<span className={styles.hours}> {span.hours}</span></th>
          {counts[index].map((count, day) => {
            const lack = short.get(`${index}/${dates[day]}`)
            return <td key={day} data-zero={count === 0 || undefined} data-short={lack ? "" : undefined}
              title={`${rosterDateLabel(dates[day])} ${span.label}最少 ${count} 人${lack ? `，${lack}` : ""}`}>
              {count}{lack && <span className="sr-only">，人力不足</span>}</td>
          })}
          <td colSpan={sums} />
        </tr>
      ))}{duties && <tr data-kind="duty">
        <th scope="row" className={styles.name}>值班</th>
        {duties.days.map((count, day) => <td key={day} data-short={count === 0 ? "" : undefined}
          title={`${rosterDateLabel(dates[day])} ${count ? `${count} 人值班` : "沒有人值班"}`}>
          {count}{count === 0 && <span className="sr-only">，沒有人值班</span>}</td>)}
        <td colSpan={sums} />
      </tr>}</tfoot>
    </table>
  )
}

/** A day's shift or day off, with 休 for leave of the whole shift and its 值班 under it. */
const DayChips = ({ leave, duty, children }: { leave: ReactNode; duty: ReactNode; children: ReactNode }) =>
  leave || duty ? <span className={styles.stack}>{children}{leave}{duty}</span> : children

const PersonRow = memo(function PersonRow({ person, place, row, reference, month, shifts, longLeaves, calendar, problems, offGap, rules, duties, before, leaveDays, wholeLeaveDays, lead, own, activeDate }: {
  person: SheetPerson
  place: number
  row: SheetRow
  reference: SheetRow | undefined
  month: string
  shifts: RosterShiftType[]
  longLeaves: LongLeave[] | null
  calendar: SheetCalendar | null
  problems: SheetProblem[] | undefined
  offGap: number | undefined
  rules: SheetRules | undefined
  duties: number | undefined
  before: UnitSheet["before"]
  leaveDays: UnitSheet["leaveDays"]
  wholeLeaveDays: UnitSheet["wholeLeaveDays"]
  lead: ((person: SheetPerson, place: number) => ReactNode) | undefined
  own: boolean
  activeDate: string | undefined
}) {
  const totals = personTotals(person, row, month, longLeaves)
  const badge = nameTag(person, unitDays(new Map([[person.employeeId, row]])).units.get(person.employeeId))
  const gapText = offGap ? daysOffGapText(offGap) : undefined
  const notices = duties === undefined ? undefined : dutyNotices(person.employeeId, row, { before, leaveDays, shifts })
  const tight = rules && tightNotices(person.employeeId, row, { month, before, longLeaves, wholeLeaveDays }, rules, rules.worked[person.employeeId])
  const holidays = new Set(calendar?.holidays.map((holiday) => holiday.date))
  const personProblem = problems?.find((problem) => problem.date === null)
  const balance = (minutes: number | undefined, label: string) => (
    <td className={styles.sum} data-short={minutes !== undefined && minutes < 0 || undefined}
      title={minutes === undefined ? `${label}未設定` : minutes < 0 ? `${label}不足` : undefined}>
      {minutes === undefined ? <span className={styles.unset}>未設定</span> : hourNumber(minutes)}</td>
  )
  return (
    <tr data-person={person.employeeId} data-problem={personProblem ? "" : undefined}>
      <th scope="row" className={styles.name}>
        <div>
          {lead?.(person, place)}
          <span className={styles.person} data-own={own || undefined}>{person.name}</span>
          {badge && <span className={styles.badge} data-unit={"unit" in badge && badge.unit || undefined} title={person.returnReason ? `${badge.title}：${person.returnReason}` : badge.title}>{badge.text}</span>}
        </div>
      </th>
      {monthDates(month).map((date) => {
        const entry = row.get(date)
        const away = longLeaveOn(longLeaves ?? undefined, person.employeeId, date)
        const onLeave = !away && entry?.kind === "work" && wholeLeaveOn(wholeLeaveDays, person.employeeId, date)
        const changed = !sameEntry(entry, reference?.get(date))
        const problem = problems?.find((item) => item.date === date)
        const notice = notices?.get(date)
        const close = tight?.get(date)
        const before = reference?.get(date)
        // A 值班 that is all that was added marks itself, not the shift above it.
        const shiftChanged = changed && !(entry?.duty && before && sameEntry(withDuty(entry, undefined), withDuty(before, undefined)))
        const summary = `${away ? `${longLeaveLabel(away)}${entry ? `，已排${cellSummary(entry, shifts)}` : ""}` : cellSummary(entry, shifts)}${onLeave ? `，${leaveDayLabel}` : ""}${
          changed ? "，已改" : ""}${problem ? `，${problem.message}` : ""}${notice ? `，${notice.text}` : ""}${close ? `，${close}` : ""}`
        return (
          <td key={date} role="gridcell" data-cell={date} tabIndex={date === activeDate ? 0 : -1} title={problem?.message ?? ([entry?.unit && cellSummary(entry, shifts), notice?.text, close, onLeave && leaveDayLabel].filter(Boolean).join("，") || undefined)}
            data-day={holidays.has(date) ? "holiday" : dateWeekday(date) % 6 === 0 ? "weekend" : undefined}
            data-problem={problem ? "" : undefined} aria-label={`${person.name} ${rosterDateLabel(date)}，${summary}`}>
            {entry ? <DayChips leave={onLeave && <span className={`${chips.chip} ${styles.shift}`} data-tone="away">休</span>} duty={entry.duty && <span className={`${chips.chip} ${styles.shift}`} data-tone="duty" data-elsewhere={entry.unit && ""}
              data-changed={changed && before?.duty?.code !== entry.duty.code || undefined} data-notice={notice ? "" : undefined}>
              {dutyBadge(dutyName(entry.duty, shifts))}</span>}>
              <span className={`${chips.chip} ${styles.shift}`} data-tone={entryTone(entry)} data-elsewhere={entry.unit && ""} data-changed={shiftChanged || undefined} data-notice={close ? "" : undefined}
                data-adjusted={adjustedTimes(entry, shifts) ? "" : undefined} data-noted={entry.note ? "" : undefined}>{shiftBadge(entry, false)}</span></DayChips>
              : away ? <span className={`${chips.chip} ${styles.shift}`} data-tone="away" data-changed={changed || undefined}>假</span>
                : changed ? <span className={styles.cleared} /> : null}
          </td>
        )
      })}
      <td className={styles.sum} data-short={gapText ? "" : undefined} title={gapText && `休假${gapText}`}>
        {totals.off}{calendar && <span className={styles.of}>/{calendar.daysOff}</span>}{gapText && <span className="sr-only">，{gapText}</span>}</td>
      <td className={styles.sum}>{hourNumber(totals.workMinutes)}</td>
      {duties !== undefined && <td className={styles.sum}>{duties}</td>}
      {balance(totals.annual, "特休")}
      {balance(totals.comp, "補休")}
    </tr>
  )
})
