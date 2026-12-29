export type RosterSegment = {
  start: string
  end: string
  startNextDay: boolean
  endNextDay: boolean
}

/** 值班 added to a day that has a shift or a day off, in minutes from its midnight. It counts as a time, never as hours. */
export type RosterDuty = { code: string; shiftId?: number; start: number; end: number }
/** unit: another unit's day in force, which the person keeps until theirs plans it. */
export type RosterEntry = { code: string; note: string | null; shiftId?: number; duty?: RosterDuty; unit?: string } &
  ({ kind: "work"; segments: RosterSegment[] } | { kind: "off"; segments: [] })
/** An approved 調班 or 代班 that changed an effective day: the case, the people it concerned and the managers who approved it. */
export type RosterSource = { caseId: string; kind: "swap" | "substitute"; people: number[]; reviewers: number[] }
/** name: how the unit view names a colleague's day off, the same for every kind of day off. */
export type RosterDay = RosterEntry & { employeeId: number; date: string; name?: string; effective?: boolean; source?: RosterSource }
export type RosterShiftType = {
  id: number
  code: string
  name: string
  /** duty: a 值班 of the unit, which goes beside a shift and never is one. */
  kind: RosterEntry["kind"] | "duty"
  legacy: boolean
  departmentId: number | null
  selectable: boolean
  note: string | null
  defaults: { start: number; end: number }[]
}
export type RosterDraft = { revision: number; days: RosterDay[]; shifts: RosterShiftType[] }

export type RosterEdit = {
  unitId: number
  employeeId: number
  month: string
  dates: string[]
  revision: number
  entry: RosterEntry | null
  legacy?: boolean
}

const monthPattern = /^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/
const datePattern = /^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/
const timePattern = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
const dayMinutes = 24 * 60
export const rosterNoteLimit = 100
export const rosterCodePattern = /^[A-Z][A-Z0-9:-]{0,11}$/

export const taipeiDate = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short" }).format(new Date())

export function validRosterMonth(value: unknown): value is string {
  return typeof value === "string" && monthPattern.test(value)
}

export function validRosterDate(value: unknown): value is string {
  if (typeof value !== "string" || !datePattern.test(value)) return false
  const parsed = new Date(value + "T00:00:00.000Z")
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const integer = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= 2147483647

function validSegment(value: unknown): value is RosterSegment {
  return record(value) &&
    typeof value.start === "string" && timePattern.test(value.start) &&
    typeof value.end === "string" && timePattern.test(value.end) &&
    typeof value.startNextDay === "boolean" && typeof value.endNextDay === "boolean"
}

function parseDuty(value: unknown): RosterDuty | undefined {
  if (!record(value) || typeof value.code !== "string" || !rosterCodePattern.test(value.code)) return
  const { code, start, end } = value
  return integer(start, 0) && integer(end, 1) && start < end && end < 2 * dayMinutes ? { code, start, end } : undefined
}

export function parseRosterEdit(value: unknown): RosterEdit | undefined {
  if (!record(value)) return
  const { unitId, employeeId, month, dates, revision, entry } = value
  if (!integer(unitId, 1) || !integer(employeeId, 1) || !integer(revision, 0) || !validRosterMonth(month)) return
  if (!Array.isArray(dates) || !dates.length || dates.length > 31 || new Set(dates).size !== dates.length ||
      !dates.every((date): date is string => validRosterDate(date) && date.startsWith(month + "-"))) return

  if (entry === null) return { unitId, employeeId, month, dates, revision, entry }
  if (!record(entry) || !Array.isArray(entry.segments)) return
  const legacy = entry.code === undefined && entry.note === undefined
  const code = legacy ? (entry.kind === "work" ? "X" : "OFF") : entry.code
  if (typeof code !== "string" || !rosterCodePattern.test(code) ||
      (!legacy && entry.note !== null && (typeof entry.note !== "string" || Array.from(entry.note).length > rosterNoteLimit))) return
  const duty = entry.duty === undefined ? undefined : parseDuty(entry.duty)
  if (entry.duty !== undefined && (!duty || legacy)) return
  const fields = { code, note: typeof entry.note === "string" ? entry.note.trim() || null : null, ...duty && { duty } }
  const edit = { unitId, employeeId, month, dates, revision, legacy }
  if (entry.kind === "off" && !entry.segments.length) {
    return { ...edit, entry: { ...fields, kind: "off", segments: [] } }
  }
  if (entry.kind !== "work" || !entry.segments.length || entry.segments.length > dayMinutes ||
      !entry.segments.every(validSegment)) return
  return { ...edit, entry: { ...fields, kind: "work", segments: entry.segments } }
}

export function rosterMinutes(time: string, nextDay: boolean) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + (nextDay ? dayMinutes : 0)
}

export function rosterSegmentIssue(segments: RosterSegment[]) {
  const invalid = new Set<number>()
  const messages = new Set<string>()
  const intervals: { start: number; end: number; index: number }[] = []
  if (!segments.length) messages.add("請新增至少一段工作時段。")
  segments.forEach((segment, index) => {
    if (!validSegment(segment)) {
      invalid.add(index)
      messages.add("請填寫開始和結束時間。")
      return
    }
    const start = rosterMinutes(segment.start, segment.startNextDay)
    const end = rosterMinutes(segment.end, segment.endNextDay)
    if (end <= start) {
      invalid.add(index)
      messages.add("結束日期與時間須晚於開始。")
      return
    }
    intervals.push({ start, end, index })
  })
  intervals.sort((first, second) => first.start - second.start)
  let furthest: (typeof intervals)[number] | undefined
  for (const interval of intervals) {
    if (furthest && interval.start < furthest.end) {
      invalid.add(furthest.index)
      invalid.add(interval.index)
      messages.add("標示的時段互相重疊，請調整日期或時間。")
    }
    if (!furthest || interval.end > furthest.end) furthest = interval
  }
  if (messages.size) return { invalid, message: [...messages].join("") }
}
