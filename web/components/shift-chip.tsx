import type { ReactNode } from "react"
import { dutyBadge, dutyShifts, dutyTimes } from "../lib/duty"
import { dutyName, rosterShiftFor, segmentRanges, shortRange, type MinuteRange } from "../lib/roster-calendar"
import type { RosterEntry, RosterShiftType } from "../lib/roster-draft"
import { shiftTone, type ShiftTone } from "../lib/roster-view"
import { adjustedTimes } from "../lib/unit-sheet"
import styles from "./shift-chip.module.css"

/** A shift as its code on its colour, the same wherever a roster is laid out by date. */
export function ShiftChip({ tone, className, children }: { tone: ShiftTone; className?: string; children: ReactNode }) {
  return <span className={`${styles.chip} ${className ?? ""}`} data-tone={tone}>{children}</span>
}

export const entryTone = (entry: RosterEntry) => shiftTone(entry.kind, entry.code, segmentRanges(entry.segments))
export const typeTone = (shift: RosterShiftType) => shift.kind === "duty" ? "duty" : shiftTone(shift.kind, shift.code, shift.defaults)
const entryName = (entry: RosterEntry & { name?: string }, shifts: RosterShiftType[]) =>
  rosterShiftFor(entry, shifts)?.name ?? entry.name ?? entry.code

/** One day of the week table: the shift's code, or what the day off is; the times only where they are the day's own. */
export function WeekShift({ entry, shifts, pending }: { entry: RosterEntry & { name?: string }; shifts: RosterShiftType[]; pending: boolean }) {
  const shift = rosterShiftFor(entry, shifts)
  // A shift with no times to look up, as one from before the unit's shifts, shows the day's.
  const times = entry.kind === "off" ? undefined : shift?.defaults.length ? adjustedTimes(entry, shifts) : segmentRanges(entry.segments)
  const chip = (
    <span className={`${styles.chip} ${styles.week}`} data-tone={entryTone(entry)} data-pending={pending || undefined}
      data-elsewhere={entry.unit && ""}>
      <span>{entry.kind === "off" || shift?.legacy ? entryName(entry, shifts) : entry.code}</span>
      {times?.map((time) => <span key={time.start} className={styles.times}>{shortRange(time)}</span>)}
    </span>
  )
  if (!entry.duty) return chip
  return <span className={styles.stack}>{chip}
    <span className={`${styles.chip} ${styles.week} ${styles.under}`} data-tone="duty" data-pending={pending || undefined}
      data-elsewhere={entry.unit && ""}>
      {dutyName(entry.duty, shifts)}</span></span>
}

export const shiftTimes = (times: MinuteRange[]) => times.map(shortRange).join("、")

/** 班別時間: the times behind each code, beside a roster that shows only codes. */
export function ShiftTimes({ shifts, pending }: { shifts: RosterShiftType[]; pending: boolean }) {
  const work = shifts.filter((shift) => shift.kind === "work" && shift.selectable && shift.defaults.length)
  const duties = dutyShifts(shifts)
  if (!work.length && !duties.length && !pending) return null
  return (
    <section className={styles.legend} aria-labelledby="shift-times">
      <h2 id="shift-times">班別時間</h2>
      <ul>
        {work.map((shift) => <li key={shift.id}><ShiftChip tone={typeTone(shift)}>{shift.code}</ShiftChip>{shiftTimes(shift.defaults)}</li>)}
        {duties.map((shift) => <li key={shift.id}><ShiftChip tone="duty">{dutyBadge(shift.name)}</ShiftChip>{dutyTimes(shift.defaults[0])}</li>)}
        {pending && <li><span className={styles.chip} data-pending aria-hidden="true" />虛線為尚未生效</li>}
      </ul>
    </section>
  )
}
