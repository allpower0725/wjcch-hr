import {
  completeSetting, onDuty, plannableDates, restBetween, shortageText, shortages, spanLabel, parseAutoSetting, suggestedDaysOff, type AutoDay, type AutoSetting,
  type AutoShortage, type AutoSpan,
} from "./auto-roster"
import { plainDaysOff } from "./auto-roster-plan"
import { longLeaveOn, type LongLeave } from "./long-leave"
import { dayMinutes, monthDates, offsetDate, shortRosterDate, type MinuteRange } from "./roster-calendar"
import type { RosterShiftType } from "./roster-draft"
import {
  blankDates, dutyIssues, hourNumber, noteGroups, noteList, staffingSpans, workedRanges, type NoteList, type SheetCalendar, type SheetPerson, type SheetRow, type UnitSheet,
} from "./unit-sheet"

/** What 全單位排班 and 主管簽核 remind of: too few people, too few days off, too many days in a row, too little rest, and 值班 to look
 * at again. They only tell; nothing is kept from being saved, sent or approved. */

/** What the database has for a unit's month. */
export type RulesRead = {
  setting: unknown
  employment: { employeeId: number; from: string | null; to: string | null }[]
  /** The days off the month's last 自動排班 was to give. */
  daysOff: Record<string, number> | null
  /** How many days in a row each person has worked when the month begins. */
  worked: Record<string, number>
  /** For a unit without a setting: when its shifts of the six months before began and ended. */
  history: [employeeId: number, date: string, start: number, end: number][] | null
}
/** The most days in a row and the least minutes between two shifts. */
export type ShiftLimits = Pick<AutoSetting, "maxRun" | "minRest">
/** What a month is held against. */
export type SheetRules = ShiftLimits & {
  /** The people needed; nothing for a unit that never said. */
  spans: AutoSpan[] | null
  /** The days off each person is to have. */
  daysOff: Record<string, number>
  worked: Record<string, number>
}

/** The unit's own rules, or those its rosters so far show, as the window of 自動排班 opens with. */
export function sheetRules(read: RulesRead, { month, longLeaves }: { month: string; longLeaves?: LongLeave[] | null }, calendar: SheetCalendar | null): SheetRules {
  const saved = read.setting === null ? null : parseAutoSetting(read.setting) ?? null
  const history = (read.history ?? []).map(([employeeId, date, start, end]): AutoDay => ({ employeeId, date, code: "", ranges: [{ start, end }] }))
  const { maxRun, minRest } = saved ?? completeSetting(null, [], [], history, new Set()).setting
  const days = monthDates(month).length
  const suggested = calendar ? read.employment.map((employed) => [employed.employeeId, suggestedDaysOff(calendar.daysOff, plannableDates(month, employed,
    (date) => Boolean(longLeaveOn(longLeaves ?? undefined, employed.employeeId, date))).length, days)]) : []
  return { spans: saved?.spans ?? null, maxRun, minRest, daysOff: { ...Object.fromEntries(suggested), ...read.daysOff }, worked: read.worked }
}

/** A unit's month as the database gives it. */
export type WithRead<T extends { rules?: SheetRules }> = Omit<T, "rules"> & { rules?: RulesRead | null }
/** The month for the browser, which gets the rules alone and not the shifts of half a year they come from. */
export const withRules = <T extends { longLeaves?: LongLeave[] | null; rules?: RulesRead | null }>(read: T, month: string, calendar: SheetCalendar | null) =>
  ({ ...read, rules: read.rules ? sheetRules(read.rules, { month, longLeaves: read.longLeaves }, calendar) : undefined })

type Month = Pick<UnitSheet, "month" | "before" | "leaveDays" | "wholeLeaveDays" | "longLeaves" | "shifts">
/** The first and the last day of a stretch of shifts, or the two days with too little rest between them. */
type Stretch = { from: string; to: string; days: number }

/** The shifts of a person's month too many in a row or too close to each other; worked: the days in a row when it begins. */
export function tightShifts(employeeId: number, row: SheetRow, sheet: Pick<Month, "month" | "before" | "wholeLeaveDays" | "longLeaves">, { maxRun, minRest }: ShiftLimits, worked = 0) {
  const ranges = workedRanges(sheet, employeeId, row)
  const at = (date: string): MinuteRange[] => ranges.get(date) ?? []
  const dates = monthDates(sheet.month)
  const runs: Stretch[] = []
  const rests: Stretch[] = []
  let run = worked
  dates.forEach((date, index) => {
    if (!at(date).length) { run = 0; return }
    run += 1
    const before = offsetDate(date, -1)
    if (at(before).length && restBetween(at(before), at(date)) < minRest) rests.push({ from: before, to: date, days: 2 })
    if (run > maxRun && !at(dates[index + 1]).length) runs.push({ from: offsetDate(date, 1 - run), to: date, days: run })
  })
  return { runs, rests }
}

const restText = (minutes: number) => `${hourNumber(minutes)} 小時`
const stretchText = ({ from, to }: Stretch) => `${shortRosterDate(from)}–${shortRosterDate(to)}`

/** What to say on each of those days. */
export function tightNotices(employeeId: number, row: SheetRow, sheet: Parameters<typeof tightShifts>[2], limits: ShiftLimits, worked?: number) {
  const { runs, rests } = tightShifts(employeeId, row, sheet, limits, worked)
  const notices = new Map<string, string>()
  const add = (date: string, text: string) => notices.set(date, [notices.get(date), text].filter(Boolean).join("，"))
  for (const run of runs) for (let date = run.from; date <= run.to; date = offsetDate(date, 1)) add(date, `連續上班 ${run.days} 天（${stretchText(run)}）`)
  for (const rest of rests) {
    add(rest.from, `和 ${shortRosterDate(rest.to)} 的班間隔不到 ${restText(limits.minRest)}`)
    add(rest.to, `和 ${shortRosterDate(rest.from)} 的班間隔不到 ${restText(limits.minRest)}`)
  }
  return notices
}

export type Reminder = NoteList & {
  tone: "red" | "orange"
  /** One word for what it is about, for the card that stands for all of them on a phone. */
  about: string
}
export type Reminders = {
  list: Reminder[]
  /** What is short, by the place of the span under the sheet and the date. */
  short: ReadonlyMap<string, string>
  /** How many days off someone has too few, below zero. */
  offGaps: ReadonlyMap<number, number>
}

/** The month's reminders, those to act on first. While it is still being filled in, only what its blank days can no longer make up for
 * counts; settled: they are taken as they are, nobody at work and no day off. */
export function sheetReminders({ sheet, people, rows, rules, holidays, settled = false, filled = false }: {
  sheet: Month
  people: Pick<SheetPerson, "employeeId" | "name">[]
  rows: ReadonlyMap<number, SheetRow>
  /** None for a month that is over: only 值班 is looked at. */
  rules: SheetRules | undefined
  /** Nothing when 全院行事曆 cannot be read: what is needed then is not known. */
  holidays: ReadonlySet<string> | undefined
  settled?: boolean
  /** 自動排班 has filled what it could, so people are missing even where someone is left blank. */
  filled?: boolean
}): Reminders {
  const { reassign, check } = dutyIssues(people, rows, sheet)
  const missing = rules?.spans && holidays ? joined(staffShortages(sheet, rows, rules.spans, holidays, settled || filled)) : []
  const offGaps = new Map(rules ? people.flatMap(({ employeeId }) => {
    const row = rows.get(employeeId)
    const target = rules.daysOff[employeeId]
    if (!row?.size || target === undefined) return []
    const gap = plainDaysOff(row) + (settled ? 0 : blankDates(row, employeeId, sheet.month, sheet.longLeaves).length) - target
    return gap < 0 ? [[employeeId, gap] as const] : []
  }) : [])
  const tight = rules ? people.map(({ employeeId, name }) => ({ name, ...tightShifts(employeeId, rows.get(employeeId) ?? new Map(), sheet, rules, rules.worked[employeeId]) })) : []
  const stretches = (kind: "runs" | "rests", title: string, unit: string) => {
    const groups = noteGroups(tight.flatMap((person) => person[kind].map((stretch): [string, string] => [person.name, stretchText(stretch)])))
    return noteList(groups, title, { total: `${groups.length} 人 ${groups.reduce((total, [, items]) => total + items.length, 0)} ${unit}` })
  }
  const lacking = people.flatMap(({ employeeId, name }): [string, string][] => offGaps.has(employeeId) ? [[name, `少 ${-offGaps.get(employeeId)!} 天`]] : [])
  const said = (tone: Reminder["tone"], about: string, note: NoteList | undefined): Reminder[] => note ? [{ ...note, tone, about }] : []
  return {
    list: [
      ...said("red", "值班", reassign),
      ...said("red", "人力", noteList(noteGroups(missing.map(({ date, missing: count, ...span }) => [shortRosterDate(date), `${spanLabel(span)} 少 ${count} 人`])),
        "人力不足", { total: `${missing.length} 處` })),
      ...said("red", "休假", noteList(noteGroups(lacking), "休假不足", { total: `${lacking.length} 人` })),
      ...said("orange", "班次安排", stretches("runs", `連續上班超過 ${rules?.maxRun} 天`, "次")),
      ...said("orange", "班次安排", stretches("rests", `兩班間隔不到 ${restText(rules?.minRest ?? 0)}`, "次")),
      ...said("orange", "值班", check),
    ],
    short: shortCells(missing),
    offGaps,
  }
}

/** Where people are missing though everyone still blank would come; those with nothing planned all month are not waited for. */
function staffShortages(sheet: Month, rows: ReadonlyMap<number, SheetRow>, spans: AutoSpan[], holidays: ReadonlySet<string>, settled: boolean) {
  const found = shortages([...rows].map(([id, row]) => workedRanges(sheet, id, row, true)), { spans }, sheet.month, holidays)
  if (settled || !found.length) return found
  const blank = [...rows].filter(([, row]) => row.size).map(([id, row]) => new Set(blankDates(row, id, sheet.month, sheet.longLeaves)))
  // How far into the next day a shift of the unit lasts: whoever is blank the day before could still have it.
  const into = Math.max(0, ...sheet.shifts.filter((shift) => shift.kind === "work" && shift.selectable && shift.defaults.length)
    .flatMap((shift: RosterShiftType) => onDuty(shift.defaults).map((part) => part.end - dayMinutes)))
  return found.filter(({ date, start, missing }) =>
    missing > blank.filter((dates) => dates.has(date) || start < into && dates.has(offsetDate(date, -1))).length)
}

/** One shortage for spans that follow each other and lack as many, so that an evening counts once however its hours are split. */
function joined(missing: AutoShortage[]) {
  const found: AutoShortage[] = []
  for (const item of missing) {
    const last = found.at(-1)
    if (last?.date === item.date && last.end === item.start && last.missing === item.missing) found[found.length - 1] = { ...last, end: item.end }
    else found.push(item)
  }
  return found
}

/** The counts under the sheet that shortages fall into. */
function shortCells(missing: AutoShortage[]) {
  const cells = new Map<string, string>()
  for (const item of missing) staffingSpans.forEach((span, index) => {
    if (item.start >= span.end || item.end <= span.start) return
    const key = `${index}/${item.date}`
    cells.set(key, [cells.get(key), shortageText(item)].filter(Boolean).join("、"))
  })
  return cells
}
