import {
  completeSetting, parseAutoSetting, plannableDates, shortages, type AutoDay, type AutoFilled, type AutoInput, type AutoSetting,
  type AutoShift, type AutoShortage,
} from "./auto-roster"
import type { AutoPreferences } from "./auto-roster-model"
import { monthStats } from "./hospital-calendar"
import { longLeaveOn } from "./long-leave"
import { monthDates, offsetDate, segmentRanges, type MinuteRange } from "./roster-calendar"
import { isPlainDayOff } from "./roster-days-off"
import { validRosterMonth, type RosterEntry, type RosterShiftType } from "./roster-draft"
import {
  editedRow, fromChanges, parseSheetChanges, sameEntry, sheetRows, shiftEntry, type SheetChange, type SheetEdits, type SheetRow, type UnitSheet,
} from "./unit-sheet"
import { cellKey, type FilledCells, type SheetCell } from "./unit-sheet-state"

/** 自動排班 on 全單位排班: what the page and the server each need of a unit's month before and after it is filled. */

export type AutoEmployment = { employeeId: number; from: string | null; to: string | null }
/** What the database keeps for a unit's month; history is each day of its rosters in force in the six months before. */
export type AutoRead = {
  revision: number
  setting: unknown
  employment: AutoEmployment[]
  filled: AutoFilled[] | null
  history: [employeeId: number, date: string, code: string, starts: number[], ends: number[]][]
}
/** What the window opens with. suggested: nobody has saved a setting yet. */
export type AutoView = {
  revision: number
  setting: AutoSetting
  suggested: boolean
  /** There are rosters in force in the six months before to suggest it from. */
  known: boolean
  employment: AutoEmployment[]
  filled: AutoFilled[]
  /** The days off and the holidays 全院行事曆 has for the month. */
  daysOff: number
  holidays: string[]
}
/** One draft as it is kept, to be compared later with the roster the head settled on. */
export type AutoRun = {
  /** The unit's setting then, and what each thing to avoid cost. */
  setting: AutoSetting & { preferences: AutoPreferences }
  daysOff: Record<string, number>
  kept: AutoFilled[]
  result: AutoFilled[]
  shortages: AutoShortage[]
  milliseconds: number
}
export type AutoPost =
  | { action: "setting"; unitId: number; month: string; revision: number; setting: AutoSetting }
  | { action: "run"; unitId: number; month: string; revision: number; baseKey: string; daysOff: Record<string, number>; changes: SheetChange[] }

export const autoShifts = (shifts: RosterShiftType[]): AutoShift[] => shifts
  .filter((shift) => shift.kind === "work" && shift.selectable && shift.defaults.length)
  .map((shift) => ({ code: shift.code, ranges: shift.defaults }))

const historyDays = (read: AutoRead): AutoDay[] => read.history.map(([employeeId, date, code, starts, ends]) =>
  ({ employeeId, date, code, ranges: starts.map((start, index) => ({ start, end: ends[index] })) }))

export function autoView(sheet: UnitSheet, read: AutoRead, holidays: ReadonlySet<string>): AutoView {
  const saved = read.setting === null ? null : parseAutoSetting(read.setting) ?? null
  const { setting, suggested } = completeSetting(saved, sheet.people.map((person) => person.employeeId), autoShifts(sheet.shifts), historyDays(read), holidays)
  return { revision: read.revision, setting, suggested, known: read.history.length > 0, employment: read.employment, filled: read.filled ?? [],
    daysOff: monthStats(sheet.month, [...holidays]).off, holidays: [...holidays] }
}

/** Whether the setting has the person's days filled: a shift to give, and not left alone. */
export function autoPlans(setting: Pick<AutoSetting, "people">, employeeId: number) {
  const person = setting.people.find((item) => item.employeeId === employeeId)
  return person !== undefined && person.mode !== "skip" && person.codes.length > 0
}

/** Whom a run leaves out though they are not set to be: no shift is chosen for them yet. */
export const withoutShifts = (setting: Pick<AutoSetting, "people">) => new Set(setting.people
  .filter((person) => person.mode !== "skip" && !person.codes.length).map((person) => person.employeeId))

type Month = Pick<UnitSheet, "month" | "longLeaves">
/** The dates of the month each person is there for. */
export const plannable = (sheet: Month, employment: AutoEmployment[], employeeId: number) => plannableDates(sheet.month,
  employment.find((item) => item.employeeId === employeeId), (date) => Boolean(longLeaveOn(sheet.longLeaves ?? undefined, employeeId, date)))

/** The dates still blank, for everyone whose days are filled. */
export function blanksToFill(sheet: Month, rows: ReadonlyMap<number, SheetRow>, setting: Pick<AutoSetting, "people">, employment: AutoEmployment[]) {
  return new Map([...rows].filter(([id]) => autoPlans(setting, id)).map(([id, row]) =>
    [id, plannable(sheet, employment, id).filter((date) => !row.has(date))]))
}

/** The entry a filled cell got: the shift with the times the unit gives it now. */
export function filledEntry(code: string, shifts: RosterShiftType[]) {
  const shift = shifts.find((item) => item.code === code && item.selectable)
  return shift && shiftEntry(shift)
}

/** Unsent cells still as the last run left them, which another run may fill again. Those the head changed are not among them. */
export function refillable(edits: SheetEdits, filled: FilledCells | undefined, setting: Pick<AutoSetting, "people">, shifts: RosterShiftType[]): SheetCell[] {
  if (!filled?.size) return []
  return [...edits].filter(([id]) => autoPlans(setting, id)).flatMap(([employeeId, row]) => [...row].flatMap(([date, entry]) => {
    const code = filled.get(cellKey({ employeeId, date }))
    return entry && code !== undefined && sameEntry(entry, filledEntry(code, shifts)) ? [{ employeeId, date }] : []
  }))
}

export const filledCells = (filled: AutoFilled[]): FilledCells => new Map(filled.map((cell) => [cellKey(cell), cell.code]))

const dayOf = (employeeId: number, date: string, entry: RosterEntry): AutoDay =>
  ({ employeeId, date, code: entry.code, ranges: entry.kind === "work" ? segmentRanges(entry.segments) : [] })

/** The month as the solver takes it: the sheet with the head's changes, the rosters before it, and the days to fill. */
export function autoInput({ sheet, read, setting, holidays, changes, daysOff }: {
  sheet: UnitSheet
  read: AutoRead
  setting: AutoSetting
  holidays: ReadonlySet<string>
  changes: SheetChange[]
  daysOff: Readonly<Record<string, number>>
}): { input: AutoInput; kept: AutoFilled[] } {
  const base = sheetRows(sheet.days)
  const edits = fromChanges(changes, sheet, base)
  const rows = new Map(sheet.people.map(({ employeeId: id }) => [id, editedRow(base.get(id), edits.get(id))]))
  const blanks = blanksToFill(sheet, rows, setting, read.employment)
  const first = `${sheet.month}-01`
  const recent = offsetDate(first, -31)
  const history = historyDays(read)
  const kept: AutoFilled[] = []
  const people = sheet.people.map(({ employeeId }) => {
    const own = history.filter((day) => day.employeeId === employeeId)
    const past: Record<string, number> = {}
    for (const day of own) if (day.ranges.length) past[day.code] = (past[day.code] ?? 0) + 1
    const row = new Map(own.filter((day) => day.date >= recent).map((day) => [day.date, day]))
    for (const { date, ...entry } of sheet.before) if (entry.employeeId === employeeId) row.set(date, dayOf(employeeId, date, entry))
    for (const [date, entry] of rows.get(employeeId)!) {
      // 長假 takes the person off the shift that stays on their roster.
      row.set(date, longLeaveOn(sheet.longLeaves ?? undefined, employeeId, date) ? { employeeId, date, code: entry.code, ranges: [] } : dayOf(employeeId, date, entry))
      kept.push({ employeeId, date, code: entry.code })
    }
    return { employeeId, daysOff: daysOff[employeeId] ?? 0, row, open: blanks.get(employeeId) ?? [], past }
  })
  return { input: { month: sheet.month, setting, shifts: autoShifts(sheet.shifts), holidays, people }, kept }
}

/** What is short on the sheet as it stands now. */
export function sheetShortages(sheet: Pick<UnitSheet, "month" | "before" | "longLeaves">, rows: ReadonlyMap<number, SheetRow>,
  setting: Pick<AutoSetting, "spans">, holidays: ReadonlySet<string>): AutoShortage[] {
  return shortages([...rows].map(([id, row]) => {
    const days = new Map<string, MinuteRange[]>()
    for (const { employeeId, date, ...entry } of sheet.before) if (employeeId === id && entry.kind === "work") days.set(date, segmentRanges(entry.segments))
    for (const [date, entry] of row) {
      if (entry.kind === "work" && !longLeaveOn(sheet.longLeaves ?? undefined, id, date)) days.set(date, segmentRanges(entry.segments))
    }
    return days
  }), setting, sheet.month, holidays)
}

/** The days off a row holds, 特休 and other leave aside. */
export const plainDaysOff = (row: SheetRow | undefined) => [...row?.values() ?? []].filter((entry) => entry.kind === "off" && isPlainDayOff(entry.code)).length

/** Whose days off on the sheet differ from what the run was to give them: below zero as many too few, above zero too many. */
export function daysOffGaps(rows: ReadonlyMap<number, SheetRow>, setting: Pick<AutoSetting, "people">, daysOff: Readonly<Record<string, number>>) {
  return new Map([...rows].flatMap(([id, row]) => {
    const target = daysOff[id]
    if (target === undefined || !autoPlans(setting, id)) return []
    const gap = plainDaysOff(row) - target
    return gap ? [[id, gap] as const] : []
  }))
}

export const daysOffGapText = (gap: number) => `${gap < 0 ? "少" : "多"} ${Math.abs(gap)} 天`

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max

/** A request of the window, read strictly. */
export function parseAutoPost(value: unknown): AutoPost | undefined {
  if (!record(value)) return
  const { action, unitId, month, revision, baseKey } = value
  if (!whole(unitId, 1, 2147483647) || !validRosterMonth(month) || !whole(revision, 0, 2147483647)) return
  if (action === "setting") {
    const setting = parseAutoSetting(value.setting)
    return setting && { action, unitId, month, revision, setting }
  }
  if (action !== "run" || typeof baseKey !== "string" || !/^[0-9a-f]{32}$/.test(baseKey) || !record(value.daysOff)) return
  const entries = Object.entries(value.daysOff)
  const days = monthDates(month).length
  if (entries.length > 1000 || !entries.every(([id, count]) => /^[1-9][0-9]{0,9}$/.test(id) && whole(count, 0, days))) return
  const changes = parseSheetChanges(value.changes, month)
  return changes && { action, unitId, month, revision, baseKey, daysOff: value.daysOff as Record<string, number>, changes }
}
