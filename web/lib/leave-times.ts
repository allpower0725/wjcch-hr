import { offsetDate, rosterDateLabel } from "./roster-calendar"
import type { DayLabel } from "./shift-swap"
import { taipeiStamp } from "./leave-request"

/** An effective work day a leave can start or end on, with the times of each part of its shift. */
export type LeaveDay = { date: string; day: DayLabel; segments: { start: string; end: string }[] }

/** A time the form offers: the Taipei YYYY-MM-DDTHH:MM it sends, and 08:00 or 次日 06:00 as it reads. */
export type TimeChoice = { stamp: string; label: string }

/** The start, end and their days the leave form opens with; all null when nothing is chosen yet. */
export type LeaveValues = { startDate: string | null; start: string | null; endDate: string | null; end: string | null }

const grid = 30
const dayLength = 24 * 60
const midnight = (date: string) => Date.parse(`${date}T00:00:00+08:00`)
const minutesInto = (date: string, moment: string) => Math.round((Date.parse(moment) - midnight(date)) / 60_000)
const pad = (value: number) => String(value).padStart(2, "0")

/** Minutes from the day's midnight as a choice; past midnight it reads 次日. */
function choice(date: string, minutes: number): TimeChoice {
  const days = Math.floor(minutes / dayLength)
  const rest = minutes - days * dayLength
  const time = `${pad(Math.floor(rest / 60))}:${pad(rest % 60)}`
  return { stamp: `${offsetDate(date, days)}T${time}`, label: days === 0 ? time : `${days === 1 ? "次日" : `${days} 日後`} ${time}` }
}

/** Each part of the day's shift as minutes from its midnight. */
const parts = (day: LeaveDay) =>
  day.segments.map((segment) => ({ start: minutesInto(day.date, segment.start), end: minutesInto(day.date, segment.end) }))

function choices(day: LeaveDay, minutes: number[]) {
  return [...new Set(minutes)].sort((first, second) => first - second).map((value) => choice(day.date, value))
}

/** Where a leave can start on this day: the start of each part, then every half hour inside it. */
export function leaveStartChoices(day: LeaveDay): TimeChoice[] {
  return choices(day, parts(day).flatMap(({ start, end }) => {
    const times = [start]
    for (let time = Math.floor(start / grid) * grid + grid; time < end; time += grid) times.push(time)
    return times
  }))
}

/** Where a leave can end on this day: every half hour inside each part and its end, later than after when given. */
export function leaveEndChoices(day: LeaveDay, after?: string): TimeChoice[] {
  return choices(day, parts(day).flatMap(({ start, end }) => {
    const times = [end]
    for (let time = Math.floor(start / grid) * grid + grid; time < end; time += grid) times.push(time)
    return times
  })).filter((item) => after === undefined || item.stamp > after)
}

/** 12/18（五）白班 08:00–17:00, or 22:00–次日 06:00 for a shift crossing midnight. */
export function leaveDayLabel(day: LeaveDay) {
  const times = parts(day)
  const name = day.day.name ?? day.day.code ?? "班次"
  if (!times.length) return `${rosterDateLabel(day.date)}${name}`
  const first = choice(day.date, times[0].start).label
  const last = choice(day.date, times.at(-1)!.end).label
  return `${rosterDateLabel(day.date)}${name} ${first}–${last}`
}

/**
 * What the start day says when the month has no shift to choose: whether the roster is not in force yet, or it is and
 * leaves none. rostered is missing when that is not known. A month too far back to ask for keeps the second.
 */
export function noStartDayText(month: string, today: string, rostered?: boolean) {
  return rostered === false && month >= offsetDate(today, -7).slice(0, 7)
    ? `${Number(month.slice(5))} 月班表尚未生效` : "這個月沒有可以請假的班"
}

const blank: LeaveValues = { startDate: null, start: null, endDate: null, end: null }

/**
 * What the leave form opens with: the whole shift of the day it was given, or the start and end of the leave sent before
 * when both are still choices; otherwise nothing, so they are chosen again.
 */
export function initialLeaveValues(startDays: LeaveDay[], allDays: LeaveDay[],
  from: { date?: string; previous?: { startsAt: string; endsAt: string } }): LeaveValues {
  if (from.previous) {
    const start = taipeiStamp(from.previous.startsAt)
    const end = taipeiStamp(from.previous.endsAt)
    const startDay = startDays.find((day) => leaveStartChoices(day).some((item) => item.stamp === start))
    const endDay = startDay && allDays.find((day) => day.date >= startDay.date
      && leaveEndChoices(day, start).some((item) => item.stamp === end))
    return startDay && endDay ? { startDate: startDay.date, start, endDate: endDay.date, end } : blank
  }
  const day = startDays.find((item) => item.date === from.date)
  if (!day) return blank
  return { startDate: day.date, start: leaveStartChoices(day)[0]?.stamp ?? null, endDate: day.date, end: leaveEndChoices(day).at(-1)?.stamp ?? null }
}

/**
 * The 代班人 to send for a leave: each pick (shift date → colleague) whose shift is still in the quote, from today on,
 * and whose colleague is still offered for it, by date. Picks for shifts the period no longer meets are kept by the
 * form but not sent.
 */
export function chosenCovers(shifts: { date: string; candidates?: { employeeId: number }[] }[],
  picked: Record<string, number>, today: string): { date: string; employeeId: number }[] {
  return shifts
    .filter((shift) => shift.date >= today && shift.candidates?.some((person) => person.employeeId === picked[shift.date]))
    .map((shift) => ({ date: shift.date, employeeId: picked[shift.date] }))
    .sort((a, b) => a.date.localeCompare(b.date))
}
