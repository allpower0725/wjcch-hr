import { rosterMinutes, type RosterDay, type RosterDuty, type RosterEntry, type RosterSegment, type RosterShiftType } from "./roster-draft"

export const dayMinutes = 24 * 60
const weekdays = ["日", "一", "二", "三", "四", "五", "六"]

export type RosterView = "month" | "week"
export type MinuteRange = { start: number; end: number }
export type RosterDays = Map<number, Map<string, RosterDay>>

const utcDate = (date: string) => new Date(date + "T00:00:00Z")

export function offsetDate(date: string, offset: number) {
  const next = utcDate(date)
  next.setUTCDate(next.getUTCDate() + offset)
  return next.toISOString().split("T")[0]
}

export function offsetMonth(month: string, offset: number) {
  const next = utcDate(month + "-01")
  next.setUTCMonth(next.getUTCMonth() + offset)
  return next.toISOString().split("T")[0].slice(0, -3)
}

export function monthDates(month: string) {
  const first = month + "-01"
  const last = utcDate(first)
  last.setUTCMonth(last.getUTCMonth() + 1, 0)
  const count = last.getUTCDate()
  return Array.from({ length: count }, (_, index) => offsetDate(first, index))
}

export function weekDates(date: string) {
  const monday = (utcDate(date).getUTCDay() + 6) % 7
  return Array.from({ length: 7 }, (_, index) => offsetDate(date, index - monday))
}

export const dateWeekday = (date: string) => utcDate(date).getUTCDay()
export const weekdayName = (date: string) => weekdays[dateWeekday(date)]
export const shortRosterDate = (date: string) => `${Number(date.slice(-5, -3))}/${Number(date.slice(-2))}`
export const rosterDateLabel = (date: string) => `${shortRosterDate(date)}（${weekdayName(date)}）`

export function groupRosterDays(days: RosterDay[]): RosterDays {
  const groups: RosterDays = new Map()
  for (const day of days) {
    const person = groups.get(day.employeeId) ?? new Map()
    person.set(day.date, day)
    groups.set(day.employeeId, person)
  }
  return groups
}

export function clockTime(minutes: number) {
  const time = minutes % dayMinutes
  return `${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`
}

export function rangeLabel({ start, end }: MinuteRange) {
  const startNextDay = start >= dayMinutes
  const first = `${startNextDay ? "次日 " : ""}${clockTime(start)}`
  const last = end === dayMinutes ? "24:00" : `${end >= dayMinutes && !startNextDay ? "次日 " : ""}${clockTime(end)}`
  return `${first}–${last}`
}

const shortTime = (minutes: number) => {
  const time = minutes === dayMinutes ? "24" : clockTime(minutes)
  return time.endsWith(":00") ? time.slice(0, 2) : time
}

/** Times where little fits: 08–16, 08:30–17, 20–08. */
export const shortRange = ({ start, end }: MinuteRange) => `${shortTime(start)}–${shortTime(end)}`

export function segmentRanges(segments: RosterSegment[]): MinuteRange[] {
  return segments.map((part) => ({
    start: rosterMinutes(part.start, part.startNextDay),
    end: rosterMinutes(part.end, part.endNextDay),
  })).sort((first, second) => first.start - second.start)
}

export function presetSegments(shift: Pick<RosterShiftType, "defaults">): RosterSegment[] {
  return shift.defaults.map(({ start, end }) => ({
    start: clockTime(start),
    end: clockTime(end),
    startNextDay: start >= dayMinutes,
    endNextDay: end >= dayMinutes,
  }))
}

/** From this long between two parts of a shift, both leaving and coming back are punched. */
export const punchGapMinutes = 3 * 60

/**
 * How long a part of the shift starts after the part before it in time, and whether that calls for punching; undefined
 * for the first part and for parts that follow on without a break. The parts must have passed rosterSegmentIssue.
 */
export function segmentGap(segments: RosterSegment[], index: number) {
  const { start } = segmentRanges([segments[index]])[0]
  const end = Math.max(...segmentRanges(segments).map((range) => range.end).filter((value) => value <= start))
  if (!Number.isFinite(end) || end === start) return undefined
  const punch = start - end >= punchGapMinutes
  const time = (minutes: number) => `${minutes > dayMinutes ? "次日 " : ""}${minutes === dayMinutes ? "24:00" : clockTime(minutes)}`
  const apart = `中間相隔 ${durationLabel(start - end).replace(/^0 小時 /, "")}`
  return { punch, text: punch ? `${apart}，${time(end)} 下班與 ${time(start)} 上班都要打卡` : `${apart}，不用打卡` }
}

export const rosterAllowanceNote = "加給：班次工時 8 小時以內為 18:00–次日 08:00；超過 8 小時為 16:00–次日 08:00。"

const overlap = (range: MinuteRange, start: number, end: number) =>
  Math.max(0, Math.min(range.end, end) - Math.max(range.start, start))

// ranges are one shift; its total work picks the allowance window, then only the part inside clip counts.
function shiftHours(ranges: MinuteRange[], clip: MinuteRange) {
  const total = ranges.reduce((sum, range) => sum + range.end - range.start, 0)
  const allowanceStart = total > 8 * 60 ? 16 * 60 : 18 * 60
  let work = 0
  let allowance = 0
  for (const range of ranges) {
    const part = { start: Math.max(range.start, clip.start), end: Math.min(range.end, clip.end) }
    if (part.start >= part.end) continue
    work += part.end - part.start
    for (let day = Math.floor(part.start / dayMinutes) * dayMinutes; day < part.end; day += dayMinutes) {
      allowance += overlap(part, day, day + 8 * 60) + overlap(part, day + allowanceStart, day + dayMinutes)
    }
  }
  return { work, allowance }
}

export function rosterHours(ranges: MinuteRange[]) {
  return shiftHours(ranges, { start: -Infinity, end: Infinity })
}

export function rosterMonthHours(days: Map<string, RosterDay> | undefined, month: string) {
  const first = month + "-01"
  const clip = { start: 0, end: monthDates(month).length * dayMinutes }
  let work = 0
  let allowance = 0
  for (const entry of days?.values() ?? []) {
    if (entry.kind !== "work") continue
    const offset = Math.round((utcDate(entry.date).getTime() - utcDate(first).getTime()) / 86_400_000) * dayMinutes
    const ranges = segmentRanges(entry.segments).map(({ start, end }) => ({ start: start + offset, end: end + offset }))
    const hours = shiftHours(ranges, clip)
    work += hours.work
    allowance += hours.allowance
  }
  return { work, allowance }
}

export function rosterShiftTitle(shift: Pick<RosterShiftType, "code" | "name" | "kind" | "legacy">) {
  return shift.kind === "off" || shift.legacy || shift.name.startsWith(shift.code) ? shift.name : `${shift.code} ${shift.name}`
}

export function rosterShiftFor(entry: RosterEntry, shifts: RosterShiftType[]) {
  // Another unit's code may stand for another shift here.
  if (entry.unit && entry.kind === "work") return undefined
  const pinned = entry.shiftId === undefined ? undefined : shifts.find((shift) => shift.id === entry.shiftId)
  return pinned ??
    shifts.find((shift) => shift.code === entry.code && shift.selectable) ??
    shifts.find((shift) => shift.code === entry.code)
}

/** What the unit calls a 值班 on a day. */
export const dutyName = (duty: RosterDuty, shifts: RosterShiftType[]) =>
  (shifts.find((shift) => shift.kind === "duty" && shift.id === duty.shiftId) ??
    shifts.find((shift) => shift.kind === "duty" && shift.code === duty.code))?.name ?? "值班"

const menuGroup = (shift: RosterShiftType) => shift.legacy ? 2 : shift.kind === "work" ? 0 : 1

// Selectable shifts, plus the entry's own shift when it is no longer selectable and its code is not taken,
// in the menu's group order (work, leave, legacy) so keyboard order matches what is shown.
export function rosterShiftChoices(shifts: RosterShiftType[], initial?: RosterEntry) {
  const choices = shifts.filter((shift) => shift.selectable && shift.kind !== "duty")
  const original = initial && rosterShiftFor(initial, shifts)
  if (original && !original.selectable && !choices.some((shift) => shift.code === original.code)) choices.push(original)
  return choices.sort((first, second) => menuGroup(first) - menuGroup(second))
}

export function rosterEntrySummary(entry: (RosterEntry & { name?: string }) | undefined, shifts: RosterShiftType[]) {
  if (!entry) return "未排"
  const from = entry.unit ? `${entry.unit}的${entry.kind === "work" ? " " : ""}` : ""
  if (entry.name) return from + entry.name + (entry.duty ? ` ＋ ${dutyName(entry.duty, shifts)}` : "")
  const shift = rosterShiftFor(entry, shifts)
  const name = shift ? rosterShiftTitle(shift) : entry.code
  return `${from}${entry.kind === "off" ? name : `${name} · ${segmentRanges(entry.segments).map(rangeLabel).join("、")}`}${
    entry.duty ? ` ＋ ${dutyName(entry.duty, shifts)}` : ""}`
}

/** Work within a stretch of a day; carried when it belongs to the day before and runs past midnight, unit when for another unit. */
export type WorkRange = MinuteRange & { effective: boolean; carried: boolean; unit?: string }

export function workWindow(days: Map<string, RosterDay> | undefined, date: string, start: number, end: number): WorkRange[] {
  return [-1, 0, 1].flatMap((offset) => {
    const entry = days?.get(offsetDate(date, offset))
    if (entry?.kind !== "work") return []
    return segmentRanges(entry.segments).flatMap((segment) => {
      const first = Math.max(start, segment.start + offset * dayMinutes)
      const last = Math.min(end, segment.end + offset * dayMinutes)
      return first < last ? [{ start: first, end: last, effective: entry.effective === true, carried: offset < 0, ...entry.unit && { unit: entry.unit } }] : []
    })
  }).sort((first, second) => first.start - second.start)
}

/** Whether any shift runs past midnight, so that some day shows work of the day before. */
export function hasCarriedWork(days: RosterDays) {
  return [...days.values()].some((person) => [...person.values()].some((entry) =>
    entry.kind === "work" && segmentRanges(entry.segments).some((range) => range.end > dayMinutes)))
}

export function durationLabel(total: number) {
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  return `${hours} 小時${minutes ? ` ${minutes} 分` : ""}`
}

export function concurrentStaffing(lanes: MinuteRange[][], start: number, end: number) {
  const boundaries = [...new Set([start, end, ...lanes.flatMap((lane) => lane.flatMap((range) => [range.start, range.end]))])]
    .sort((a, b) => a - b)
  const counts: (MinuteRange & { count: number })[] = []
  for (let index = 1; index < boundaries.length; index += 1) {
    const first = boundaries[index - 1]
    const last = boundaries[index]
    const count = lanes.filter((lane) => lane.some((range) => range.start <= first && range.end >= last)).length
    const previous = counts.at(-1)
    if (previous?.count === count) previous.end = last
    else counts.push({ start: first, end: last, count })
  }
  return counts
}
