import { ArrowRight } from "lucide-react"
import { dutyBadge } from "../lib/duty"
import { dutyName, rosterDateLabel, shortRange } from "../lib/roster-calendar"
import type { RosterEntry, RosterShiftType } from "../lib/roster-draft"
import { shiftBadge } from "../lib/roster-view"
import { adjustedTimes, type SheetDifference } from "../lib/unit-sheet"
import { entryTone, ShiftChip } from "./shift-chip"
import styles from "./roster-changes.module.css"

const daysShown = 6

/** The days a unit's roster changes, person by person, each from what it was to what it becomes. all: every day at once, side by
 * side, for a window of their own. */
export function RosterChanges({ changes, shifts, all }: {
  changes: { person: Pick<SheetDifference["person"], "employeeId" | "name">; days: SheetDifference["days"] }[]
  shifts: RosterShiftType[]
  all?: boolean
}) {
  const shown = all ? undefined : daysShown
  const day = ({ date, before, after }: SheetDifference["days"][number]) => <li key={date}>
    <span className={styles.date}>{rosterDateLabel(date)}</span>
    <ChangeSide entry={before} shifts={shifts} /><ArrowRight size={16} role="img" aria-label="改為" /><ChangeSide entry={after} shifts={shifts} />
  </li>
  return (
    <ul className={styles.changes} data-all={all || undefined}>{changes.map(({ person, days }) => <li key={person.employeeId}>
      <strong>{person.name}</strong>
      <div>
        <ul>{days.slice(0, shown).map(day)}</ul>
        {shown && days.length > shown && <details><summary>另有 {days.length - daysShown} 天</summary><ul>{days.slice(daysShown).map(day)}</ul></details>}
      </div>
    </li>)}</ul>
  )
}

/** One side of a changed day, with its times where the code alone does not tell them. */
export function ChangeSide({ entry, shifts }: { entry: RosterEntry | null | undefined; shifts: RosterShiftType[] }) {
  if (!entry) return <span className={styles.muted}>未排</span>
  const times = adjustedTimes(entry, shifts)
  return <>
    {entry.unit && <span className={styles.muted}>{entry.unit}</span>}
    <ShiftChip tone={entryTone(entry)}>{shiftBadge(entry, false)}</ShiftChip>
    {entry.duty && <ShiftChip tone="duty"><span aria-hidden="true">{dutyBadge(dutyName(entry.duty, shifts))}</span>
      <span className="sr-only">加{dutyName(entry.duty, shifts)}</span></ShiftChip>}
    {times && <span className={styles.muted}>{times.map(shortRange).join("、")}</span>}
    {entry.note && <span className={styles.muted}>{entry.note}</span>}
  </>
}
