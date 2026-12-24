import type { RosterEntry } from "./roster-draft"
import {
  editedRow, fromChanges, sameEntry, sheetRows, toChanges, withEdits, type SheetEdits, type SheetRow, type UnitSheet,
} from "./unit-sheet"

export type SheetCell = { employeeId: number; date: string }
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
  past: { edits: SheetEdits; filled?: FilledCells }[]
  /** What 自動排班 put in last, by cell; until it runs on this page, what is known of earlier runs. */
  filled?: FilledCells
  /** The gesture the last step came from, so that one stroke across a row is undone at once. */
  stroke: number
}

export type SheetStep =
  | { type: "put"; cells: SheetCell[]; entry: RosterEntry | null; stroke: number; exact?: boolean }
  | { type: "fill"; cells: (SheetCell & { entry: RosterEntry | null })[]; filled: FilledCells; known?: FilledCells }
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

/** Starts from the changes kept on the server, or, when the sheet is read again, from those still on screen. */
export function openSheet(sheet: UnitSheet, onScreen?: SheetEdits): SheetWork {
  const base = sheetRows(sheet.days)
  const saved = sheet.plan ? fromChanges(sheet.plan.changes, sheet, base) : noEdits
  const edits = onScreen ? fromChanges(toChanges(onScreen), sheet, base) : saved
  const work = { sheet, base, edits: noEdits, rows: new Map() }
  return { ...work, edits, saved, rows: applied(work, edits), revision: sheet.plan?.revision ?? 0, past: [], stroke: 0 }
}

export function sheetReducer(work: SheetWork, step: SheetStep): SheetWork {
  switch (step.type) {
    case "put": {
      const cells = step.cells.filter(({ employeeId, date }) => {
        const now = work.rows.get(employeeId)?.get(date)
        // The same shift again leaves times and a note set for the day alone.
        return !(step.exact ? sameEntry(now, step.entry) : step.entry ? now?.kind === step.entry.kind && now.code === step.entry.code : !now)
      }).map((cell) => ({ ...cell, entry: step.entry }))
      if (!cells.length) return work
      const edits = withEdits(work.edits, work.base, cells)
      return { ...work, edits, rows: applied(work, edits), stroke: step.stroke,
        past: step.stroke === work.stroke ? work.past : [...work.past.slice(1 - history), { edits: work.edits, filled: work.filled }] }
    }
    case "fill": {
      const edits = withEdits(work.edits, work.base, step.cells)
      return { ...work, edits, rows: applied(work, edits), filled: step.filled, stroke: 0,
        past: [...work.past.slice(1 - history), { edits: work.edits, filled: work.filled ?? step.known }] }
    }
    case "undo": {
      const last = work.past.at(-1)
      return last ? { ...work, ...last, rows: applied(work, last.edits), past: work.past.slice(0, -1), stroke: 0 } : work
    }
    case "saved": return { ...work, saved: step.edits, revision: step.revision }
  }
}
