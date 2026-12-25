import { rosterShiftTitle } from "./roster-calendar"
import { rosterCodePattern } from "./roster-draft"

export const shiftNameLimit = 20
export const shiftNoteLimit = 100
export const shiftSegmentLimit = 4
const lastMinute = 2 * 24 * 60 - 1

export type ShiftTypeSegment = { start: number; end: number }
export type ShiftTypeUnit = { id: number; name: string; label: string; mode: "default" | "own"; activeCount: number }
export type ShiftTypeSetting = {
  id: number
  unitId: number | null
  code: string
  name: string
  note: string | null
  active: boolean
  /** A 值班, added to days that have a shift or a day off; set when it is added. */
  duty: boolean
  revision: number
  sortOrder: number
  segments: ShiftTypeSegment[]
  usedDays: number
}
export type ShiftTypeOverview = { units: ShiftTypeUnit[]; shifts: ShiftTypeSetting[] }
export type ShiftTypeField = "code" | "name" | "note" | "segments"
export type ShiftTypeError = { status: number; error: string; field?: ShiftTypeField }
export type ShiftTypeResult = ShiftTypeOverview | ShiftTypeError

type Times = { starts: number[]; ends: number[] }
type Details = { name: string; note: string | null } & Times
type Existing = { id: number; revision: number }
export type ShiftTypeRequest =
  | ({ action: "create"; unitId: number | null; code: string; duty?: true } & Details)
  | ({ action: "update" } & Existing & Details)
  | ({ action: "setActive"; active: boolean } & Existing)
  | ({ action: "move"; direction: "up" | "down" } & Existing)
  | { action: "copyDefault" | "revertDefault"; unitId: number }

const dutyStep = 30
/** The times a 值班 can start and end at, by the half hour over its day and the next; a time in use already is among them. */
export function dutyMinutes(kept: number | undefined, after = -1) {
  const times = Array.from({ length: (lastMinute + 1) / dutyStep }, (_, index) => index * dutyStep)
  if (kept !== undefined && !times.includes(kept)) times.push(kept)
  return times.filter((minute) => minute > after).sort((first, second) => first - second)
}

export const shiftTypeTitle = (shift: Pick<ShiftTypeSetting, "code" | "name">) =>
  rosterShiftTitle({ ...shift, kind: "work", legacy: false })

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const integer = (value: unknown, minimum: number, maximum = 2147483647): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum

function details(value: Record<string, unknown>): Details | undefined {
  const { name, note, starts, ends } = value
  if (typeof name !== "string" || (note !== null && typeof note !== "string")) return
  const trimmedName = name.trim()
  const trimmedNote = note?.trim() || null
  if (!trimmedName || Array.from(trimmedName).length > shiftNameLimit) return
  if (trimmedNote && Array.from(trimmedNote).length > shiftNoteLimit) return
  if (!Array.isArray(starts) || !Array.isArray(ends) || !starts.length || starts.length !== ends.length ||
      starts.length > shiftSegmentLimit) return
  const parts = starts.map((start, index) => ({ start: start as unknown, end: ends[index] as unknown }))
  if (!parts.every((part): part is ShiftTypeSegment =>
    integer(part.start, 0, lastMinute) && integer(part.end, 0, lastMinute) && part.start < part.end)) return
  parts.sort((first, second) => first.start - second.start)
  if (parts.some((part, index) => index > 0 && part.start < parts[index - 1].end)) return
  return { name: trimmedName, note: trimmedNote, starts: parts.map((part) => part.start), ends: parts.map((part) => part.end) }
}

export function parseShiftTypeRequest(value: unknown): ShiftTypeRequest | undefined {
  if (!record(value)) return
  const { action, id, revision, unitId } = value
  if (action === "copyDefault" || action === "revertDefault") return integer(unitId, 1) ? { action, unitId } : undefined
  if (action === "create") {
    const fields = details(value)
    if (!fields || (unitId !== null && !integer(unitId, 1)) ||
        typeof value.code !== "string" || !rosterCodePattern.test(value.code)) return
    if (value.duty !== undefined && (value.duty !== true || unitId === null || fields.starts.length !== 1)) return
    return { action, unitId, code: value.code, ...fields, ...value.duty === true && { duty: true } }
  }
  if (!integer(id, 1) || !integer(revision, 0)) return
  if (action === "update") {
    const fields = details(value)
    return fields && { action, id, revision, ...fields }
  }
  if (action === "setActive") return typeof value.active === "boolean" ? { action, id, revision, active: value.active } : undefined
  if (action === "move") {
    return value.direction === "up" || value.direction === "down" ? { action, id, revision, direction: value.direction } : undefined
  }
}
