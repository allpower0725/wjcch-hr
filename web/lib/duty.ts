import { clockTime, dayMinutes, offsetDate, segmentRanges, shortRange, shortRosterDate, type MinuteRange } from "./roster-calendar"
import type { RosterDuty, RosterEntry, RosterShiftType } from "./roster-draft"

/** 值班 goes beside a shift or a day off, once a day, and only its times are counted. */

/** The 值班 a unit can add to a day; units without any see nothing of it. */
export const dutyShifts = (shifts: RosterShiftType[]) =>
  shifts.filter((shift) => shift.kind === "duty" && shift.selectable && shift.defaults.length > 0)

/** The 值班 with the times the unit gives it now. */
export const dutyOf = (shift: Pick<RosterShiftType, "id" | "code" | "defaults">): RosterDuty =>
  ({ code: shift.code, shiftId: shift.id, start: shift.defaults[0].start, end: shift.defaults[0].end })

/** 值班 as one character for a cell: 值, or 一 and 二 for 一線值班 and 二線值班. */
export const dutyBadge = (name: string) => Array.from(name)[0] ?? "值"

/** 次日 00–08 */
export const dutyTimes = ({ start, end }: MinuteRange) => start < dayMinutes ? shortRange({ start, end })
  : `次日 ${shortRange({ start: start - dayMinutes, end: end - dayMinutes })}`

/** The same day with this 值班, or without one. */
export function withDuty<T extends RosterEntry>(entry: T, duty: RosterDuty | null | undefined): T {
  const { duty: _, ...rest } = entry
  return (duty ? { ...rest, duty } : rest) as T
}

const restMinutes = 60

/**
 * What to look at again about a day's 值班: the person's own shift at the same time, or one that starts within the hour
 * after it. A shift that ends as it starts is how 值班 usually goes. It never keeps anything from being saved.
 */
export function dutyNotice(dayOf: (date: string) => RosterEntry | undefined, date: string, name = "值班") {
  const duty = dayOf(date)?.duty
  if (!duty || duty.end <= duty.start) return undefined
  for (const offset of [-1, 0, 1]) {
    const day = offsetDate(date, offset)
    const entry = dayOf(day)
    if (entry?.kind !== "work") continue
    for (const range of segmentRanges(entry.segments)) {
      const [start, end] = [range.start + offset * dayMinutes, range.end + offset * dayMinutes]
      if (start < duty.end && end > duty.start) return `${name}時間和 ${shortRosterDate(day)} 的班重疊`
      if (start >= duty.end && start - duty.end < restMinutes) {
        const starts = offsetDate(day, Math.floor(range.start / dayMinutes))
        return `${name}後緊接著 ${shortRosterDate(starts)} ${clockTime(range.start)} 上班`
      }
    }
  }
}

/** The dates whose 值班 a change on this date can bear on. */
export const dutyNeighbours = (date: string) => [offsetDate(date, -1), date, offsetDate(date, 1)]
