import { withDuty } from "./duty"
import { monthDates } from "./roster-calendar"
import type { RosterDuty, RosterEntry } from "./roster-draft"
import {
  belowOf, editedRow, fromChanges, sameEntry, sheetBase, toChanges, withEdits, type SheetEdits, type SheetRow, type UnitSheet,
} from "./unit-sheet"

export type SheetCell = { employeeId: number; date: string }
/** The cell a key leads to from another: the arrows by one, Home and End to the ends of the row. */
export function stepCell(key: string, { employeeId, date }: SheetCell, people: number[], dates: string[]): SheetCell | undefined {
  const steps: Record<string, [row: number, column: number]> = {
    ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0], Home: [0, -dates.length], End: [0, dates.length],
  }
  if (!Object.hasOwn(steps, key)) return undefined
  const within = (place: number, length: number) => Math.max(0, Math.min(length - 1, place))
  return { employeeId: people[within(people.indexOf(employeeId) + steps[key][0], people.length)],
    date: dates[within(dates.indexOf(date) + steps[key][1], dates.length)] }
}
/** The code 自動排班 gave each cell. */
export type FilledCells = ReadonlyMap<string, string>
export const cellKey = ({ employeeId, date }: SheetCell) => `${employeeId}/${date}`

/** The sheet as it was read, the changes made to it since, and those kept on the server. */
export type SheetWork = {
  sheet: UnitSheet
  base: ReadonlyMap<number, SheetRow>
  edits: SheetEdits
  saved: SheetEdits
  revision: number
  rows: ReadonlyMap<number, SheetRow>
  /** cleared: the step that took everything back, before which nothing has effect any more. */
  past: { edits: SheetEdits; filled?: FilledCells; cleared?: boolean }[]
  /** What 自動排班 put in last, by cell; until it runs on this page, what is known of earlier runs. */
  filled?: FilledCells
  /** The gesture the last step came from, so that one stroke across a row is undone at once. */
  stroke: number
}

export type SheetStep =
  | { type: "put"; cells: SheetCell[]; entry: RosterEntry | null; stroke: number; exact?: boolean }
  /** Adds 值班 to days that have a shift or a day off, or takes it off them. */
  | { type: "duty"; cells: SheetCell[]; duty: RosterDuty | null; stroke: number }
  | { type: "fill"; cells: (SheetCell & { entry: RosterEntry | null })[]; filled: FilledCells; known?: FilledCells }
  /** Gives days exactly these entries, as one step. */
  | { type: "set"; cells: (SheetCell & { entry: RosterEntry | null })[]; stroke: number }
  /** Takes every change back, as one step, to what was sent last or is in force. */
  | { type: "clear" }
  | { type: "undo" }
  | { type: "saved"; edits: SheetEdits; revision: number }

const history = 100
const noEdits: SheetEdits = new Map()

/** Rows with the edits on them; people whose edits did not change keep their row, so only the others are drawn again. */
function applied(work: Pick<SheetWork, "base" | "edits" | "rows" | "sheet">, edits: SheetEdits) {
  return new Map(work.sheet.people.map(({ employeeId: id }) => {
    const row = work.rows.get(id)
    return [id, row && work.edits.get(id) === edits.get(id) ? row : editedRow(work.base.get(id), edits.get(id))]
  }))
}

/** What is on screen when the sheet is read again: the edits, and what they were made on. */
export type OnScreen = Pick<SheetWork, "base" | "edits" | "saved">
/** A day changed on screen and, differently, by what was read since. */
export type SheetClash = SheetCell & { mine: RosterEntry | null; theirs: RosterEntry | null }

/** Puts what was changed on screen onto a newer reading, day by day: only a day changed here is kept, the rest is as read. Where
 * both changed a day it holds what is on screen, and is named as a clash. taken counts the days that came from the reading. */
export function mergeSheet(sheet: UnitSheet, { base: oldBase, edits, saved: oldSaved }: OnScreen): { edits: SheetEdits; clashes: SheetClash[]; taken: number } {
  const base = sheetBase(sheet)
  const saved = sheet.plan ? fromChanges(sheet.plan.changes, sheet, base) : noEdits
  const cells: (SheetCell & { entry: RosterEntry | null })[] = []
  const clashes: SheetClash[] = []
  let taken = 0
  for (const { employeeId } of sheet.people) {
    const [before, mine, theirs] = [editedRow(oldBase.get(employeeId), oldSaved.get(employeeId)),
      editedRow(oldBase.get(employeeId), edits.get(employeeId)), editedRow(base.get(employeeId), saved.get(employeeId))]
    for (const date of monthDates(sheet.month)) {
      const [was, own, read] = [before.get(date), mine.get(date), theirs.get(date)]
      const changedThere = !sameEntry(read, was)
      if (sameEntry(own, was)) {
        if (changedThere) taken += 1
        cells.push({ employeeId, date, entry: read ?? null })
        continue
      }
      cells.push({ employeeId, date, entry: own ?? null })
      if (changedThere && !sameEntry(own, read)) clashes.push({ employeeId, date, mine: own ?? null, theirs: read ?? null })
    }
  }
  return { edits: fromChanges(toChanges(withEdits(noEdits, base, cells)), sheet, base), clashes, taken }
}

/** Starts from the changes kept on the server, or, when the sheet is read again, from those merged with what is on screen. */
export function openSheet(sheet: UnitSheet, merged?: SheetEdits): SheetWork {
  const base = sheetBase(sheet)
  const saved = sheet.plan ? fromChanges(sheet.plan.changes, sheet, base) : noEdits
  const edits = merged ?? saved
  const work = { sheet, base, edits: noEdits, rows: new Map() }
  return { ...work, edits, saved, rows: applied(work, edits), revision: sheet.plan?.revision ?? 0, past: [], stroke: 0 }
}

/** The cells changed as one step to undo, or as part of the one the same gesture began. */
function changed(work: SheetWork, cells: (SheetCell & { entry: RosterEntry | null })[], stroke: number): SheetWork {
  if (!cells.length) return work
  const edits = withEdits(work.edits, work.base, cells)
  return { ...work, edits, rows: applied(work, edits), stroke,
    past: stroke === work.stroke ? work.past : [...work.past.slice(1 - history), { edits: work.edits, filled: work.filled }] }
}

export function sheetReducer(work: SheetWork, step: SheetStep): SheetWork {
  switch (step.type) {
    case "put": {
      /** What this unit has on the day; another unit's is planned over, never changed or cleared. */
      const own = ({ employeeId, date }: SheetCell) => {
        const now = work.rows.get(employeeId)?.get(date)
        return now?.unit ? undefined : now
      }
      const cells = step.cells.filter((cell) => {
        const now = own(cell)
        // The same shift again leaves times and a note set for the day alone.
        return !(step.exact ? sameEntry(now, step.entry) : step.entry ? now?.kind === step.entry.kind && now.code === step.entry.code : !now)
      // Another shift leaves the day its 值班; clearing the day takes both.
      }).map((cell) => ({ ...cell, entry: !step.entry ? belowOf(work.sheet, cell.employeeId, cell.date)
        : step.exact ? step.entry : withDuty(step.entry, own(cell)?.duty) }))
      return changed(work, cells, step.stroke)
    }
    case "duty": return changed(work, step.cells.flatMap((cell) => {
      const now = work.rows.get(cell.employeeId)?.get(cell.date)
      return now && !now.unit && now.duty?.code !== step.duty?.code ? [{ ...cell, entry: withDuty(now, step.duty) }] : []
    }), step.stroke)
    case "set": return changed(work, step.cells, step.stroke)
    case "fill": {
      const edits = withEdits(work.edits, work.base, step.cells)
      return { ...work, edits, rows: applied(work, edits), filled: step.filled, stroke: 0,
        past: [...work.past.slice(1 - history), { edits: work.edits, filled: work.filled ?? step.known }] }
    }
    case "clear": return !work.edits.size ? work : { ...work, edits: noEdits, rows: applied(work, noEdits), stroke: 0,
      past: [...work.past.slice(1 - history), { edits: work.edits, filled: work.filled, cleared: true }] }
    case "undo": {
      const last = work.past.at(-1)
      return last ? { ...work, edits: last.edits, filled: last.filled, rows: applied(work, last.edits), past: work.past.slice(0, -1), stroke: 0 } : work
    }
    case "saved": return { ...work, saved: step.edits, revision: step.revision }
  }
}
