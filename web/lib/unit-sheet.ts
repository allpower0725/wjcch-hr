import { onDuty } from "./auto-roster"
import { dutyNotice, dutyOf, withDuty } from "./duty"
import { taipeiStamp } from "./leave-request"
import { longLeaveOn, wholeLeaveOn, type LeaveDay, type LongLeave } from "./long-leave"
import type { ApprovalMemberStatus, HospitalRecipient } from "./roster-approval"
import {
  concurrentStaffing, dayMinutes, dutyName, monthDates, offsetDate, presetSegments, rosterMonthHours, rosterShiftFor, segmentRanges,
  shortRosterDate, weekdayName, type MinuteRange,
} from "./roster-calendar"
import { isPlainDayOff } from "./roster-days-off"
import type { RosterUnit } from "./roster-db"
import type { SheetRules } from "./roster-reminders"
import { rosterCodePattern, rosterNoteLimit, validRosterDate, type RosterDay, type RosterEntry, type RosterShiftType } from "./roster-draft"

/** 全單位排班: one unit's month as the person who sends it arranges it, people down and dates across. */
export type SheetBalance = { set?: boolean; openMinutes?: number }
export type SheetPerson = {
  employeeId: number
  employeeNo: string
  name: string
  jobTitle?: string
  /** What the row starts from: handed in since, the unit's newest case, the roster in force, or nothing sent. */
  source: "member" | "case" | "effective" | "none"
  /** Changes with the row's content; kept with unsent changes to tell whose roster changed since. */
  key: string
  status?: ApprovalMemberStatus
  returnReason?: string
  /** Hours free before any 特休假 or 補休假 this month's sheet shows. */
  annualLeave: SheetBalance
  compLeave: SheetBalance
  /** updated: sent again since the changes were kept; swapped: a 調班 or 代班 was approved since. */
  notice?: "updated" | "swapped"
}
/** A changed cell as it is kept and sent; kind null clears the day, minutes count from its midnight. */
export type SheetChange = {
  employeeId: number
  date: string
  kind: RosterEntry["kind"] | null
  code: string | null
  note: string | null
  starts: number[]
  ends: number[]
  /** The code of the 值班 the day has; left out of a day without one. */
  duty?: string
}
export type SheetStep = { employee: string | null; title: string | null; units: string[] | null; hospital: boolean }
export type SheetVersion = {
  caseId: string
  status: string
  sent: number
  submittedAt: string
  submittedBy: string
  waitingFor: string | null
  returned: { by: string; reason: string | null; at: string } | null
}
export type UnitSheet = {
  unit: RosterUnit
  month: string
  baseKey: string
  people: SheetPerson[]
  days: RosterDay[]
  /** What another unit has in force for people who came from it, named in unit; a day of this unit takes its place. effective: none
   * in force has yet. */
  elsewhere?: RosterDay[]
  /** The roster in force, when the sheet starts from a case returned or taken back. */
  previous: RosterDay[]
  /** The last day of the month before, whose night shifts still staff the first; those worked for another unit do not. */
  before: RosterDay[]
  /** Days in force that 請假 was asked for on; they stay until it is cancelled. */
  /** duty: the whole shift is on leave and the day has 值班, which a 代班人 takes over (covered) or nobody yet (open). */
  leaveDays: { employeeId: number; date: string; duty?: "covered" | "open" }[]
  /** The shifts approved leave takes whole, from the last day of the month before; nobody is at work for them. */
  wholeLeaveDays: LeaveDay[]
  longLeaves: LongLeave[] | null
  shifts: RosterShiftType[]
  plan: { revision: number; changes: SheetChange[]; updatedAt: string; updatedBy: string } | null
  version: SheetVersion | null
  effective: boolean
  stage: {
    replaces: boolean
    hospitalSender: boolean
    needsHospitalAction: boolean
    hospitalRecipient?: HospitalRecipient | null
    routeReason: string | null
  }
  route: SheetStep[]
  /** What the reminders hold the month against; none for a month that is over. */
  rules?: SheetRules
}
/** 全院行事曆's month beside the sheet: the days off it has and its holidays; nothing when it cannot be read. */
export type SheetCalendar = { daysOff: number; holidays: { date: string; title: string }[] }
export type SheetProblem = { employeeId: number; date: string | null; kind: string; name: string; message: string }

/** One person's month, by date. */
export type SheetRow = ReadonlyMap<string, RosterEntry>
/** The changed cells of each person; null clears the day. */
export type SheetEdits = ReadonlyMap<number, ReadonlyMap<string, RosterEntry | null>>

/** Where a roster stands: in force, sent back, being approved, taken back, or not sent yet. */
export type SheetStatus = "live" | "returned" | "waiting" | "taken" | "unsent"
export const forceText = "前一版班表仍生效中"
export const liveDetail = "出勤依此班表計算"
export const handedInText = (handedIn: number, planned: number) => `同仁已送出 ${handedIn}／${planned} 人`

/** Which roster the sheet shows, for the card under its title, with a line of its own below; force: another one stays in force until this is approved. */
export function versionText(sheet: Pick<UnitSheet, "version" | "people" | "effective">): {
  status: SheetStatus; title: string; force: boolean; detail: string
} {
  const { version, people, effective: force } = sheet
  const planned = people.filter((person) => person.status !== "leave")
  const handedIn = people.filter((person) => person.source === "member").length
  const at = (value: string) => {
    const [date, time] = taipeiStamp(value).split("T")
    return `${shortRosterDate(date)}\u00a0${time}`
  }
  const joined = (detail: string) => [detail, handedIn > 0 && `另有 ${handedIn} 人之後送出`].filter(Boolean).join("・")
  if (version?.status === "submitted") {
    return { status: "waiting", title: "簽核中", force,
      detail: joined(`第 ${version.sent} 次送出，${version.waitingFor ? `等${version.waitingFor}簽核` : "等待簽核人分派"}・${at(version.submittedAt)}`) }
  }
  if (version?.status === "returned") {
    const { by, reason } = version.returned ?? {}
    return { status: "returned", title: "已退回", force, detail: joined(by ? reason ? `${by}：${reason}` : `由${by}退回` : "調整後可重新送出") }
  }
  if (version?.status === "withdrawn") return { status: "taken", title: "已取回", force, detail: joined("調整後可重新送出") }
  if (force) return { status: "live", title: "已生效的班表", force: false, detail: joined(liveDetail) }
  return { status: "unsent", title: "尚未送簽", force, detail: handedInText(handedIn, planned.length) }
}

/** When something was saved or sent: 12/29（二）11:08. */
export function stampLabel(value: string) {
  const [date, time] = taipeiStamp(value).split("T")
  return `${shortRosterDate(date)}（${weekdayName(date)}）${time}`
}

const segmentKey = (entry: RosterEntry) =>
  segmentRanges(entry.segments).map(({ start, end }) => `${start}-${end}`).join(",")

/** Whether two days hold the same shift, times, note and 值班 of the same unit; the shift's version does not matter. */
export function sameEntry(first: RosterEntry | null | undefined, second: RosterEntry | null | undefined) {
  if (!first || !second) return !first && !second
  return first.unit === second.unit && first.kind === second.kind && first.code === second.code && (first.note ?? "") === (second.note ?? "") &&
    first.duty?.code === second.duty?.code && segmentKey(first) === segmentKey(second)
}

/** A shift as a card places it: with the times the unit gives it now. */
export const shiftEntry = (shift: RosterShiftType): RosterEntry => shift.kind === "off"
  ? { code: shift.code, shiftId: shift.id, note: null, kind: "off", segments: [] }
  : { code: shift.code, shiftId: shift.id, note: null, kind: "work", segments: presetSegments(shift) }

/** The day's own times, when they are not those its shift has. */
export function adjustedTimes(entry: RosterEntry | null | undefined, shifts: RosterShiftType[]): MinuteRange[] | undefined {
  if (entry?.kind !== "work") return undefined
  const defaults = rosterShiftFor(entry, shifts)?.defaults ?? []
  if (!defaults.length) return undefined
  const times = segmentRanges(entry.segments)
  const preset = [...defaults].sort((first, second) => first.start - second.start)
  return times.length === preset.length && times.every((time, index) =>
    time.start === preset[index].start && time.end === preset[index].end) ? undefined : times
}

export function sheetRows(days: RosterDay[]): Map<number, SheetRow> {
  const rows = new Map<number, Map<string, RosterEntry>>()
  for (const { employeeId, date, ...entry } of days) {
    const row = rows.get(employeeId) ?? new Map<string, RosterEntry>()
    row.set(date, entry as RosterEntry)
    rows.set(employeeId, row)
  }
  return rows
}

const emptyRow: SheetRow = new Map()

/** Each person's month as it was read: the unit's days, and under them those another unit has in force. */
export const sheetBase = ({ days, elsewhere = [] }: Pick<UnitSheet, "days" | "elsewhere">) => sheetRows([...elsewhere, ...days])

/** What a day falls back to once the unit's shift is taken off it: another unit's in force, or nothing. */
export const belowOf = ({ elsewhere = [] }: Pick<UnitSheet, "elsewhere">, employeeId: number, date: string): RosterEntry | null =>
  sheetRows(elsewhere.filter((day) => day.employeeId === employeeId && day.date === date)).get(employeeId)?.get(date) ?? null

/** Whether the unit itself has planned any day of the row. */
export const plannedHere = (row: SheetRow | undefined) => [...row?.values() ?? []].some((entry) => !entry.unit)

/** Who still has days of another unit, with the names of those units, and how many days those are. */
export function unitDays(rows: ReadonlyMap<number, SheetRow>) {
  let days = 0
  const units = new Map<number, string[]>()
  for (const [employeeId, row] of rows) {
    const names = [...row.values()].flatMap((entry) => entry.unit ?? [])
    if (!names.length) continue
    days += names.length
    units.set(employeeId, [...new Set(names)])
  }
  return { units, days, title: `${units.size} 人有原單位的班` }
}

/** Puts cells into the edits; one that is back to what the sheet starts from is no edit. People not touched keep their map. */
export function withEdits(edits: SheetEdits, base: ReadonlyMap<number, SheetRow>,
  cells: { employeeId: number; date: string; entry: RosterEntry | null }[]): SheetEdits {
  const next = new Map(edits)
  const touched = new Map<number, Map<string, RosterEntry | null>>()
  for (const { employeeId, date, entry } of cells) {
    const row = touched.get(employeeId) ?? new Map(next.get(employeeId))
    touched.set(employeeId, row)
    if (sameEntry(entry, base.get(employeeId)?.get(date))) row.delete(date)
    else row.set(date, entry)
  }
  for (const [employeeId, row] of touched) {
    if (row.size) next.set(employeeId, row)
    else next.delete(employeeId)
  }
  return next
}

/** A person's month with their edits on it. */
export function editedRow(base: SheetRow | undefined, edits: ReadonlyMap<string, RosterEntry | null> | undefined): SheetRow {
  if (!edits?.size) return base ?? emptyRow
  const row = new Map(base)
  for (const [date, entry] of edits) {
    if (entry) row.set(date, entry)
    else row.delete(date)
  }
  return row
}

export function toChanges(edits: SheetEdits): SheetChange[] {
  return [...edits].flatMap(([employeeId, row]) => [...row].map(([date, held]): SheetChange => {
    // Another unit's day is there again once this unit's is taken off.
    const entry = held?.unit ? null : held
    const times = entry ? segmentRanges(entry.segments) : []
    return { employeeId, date, kind: entry?.kind ?? null, code: entry?.code ?? null, note: entry?.note ?? null,
      starts: times.map((time) => time.start), ends: times.map((time) => time.end), ...entry?.duty && { duty: entry.duty.code } }
  })).sort((first, second) => first.employeeId - second.employeeId || first.date.localeCompare(second.date))
}

/** The changes kept earlier as edits of today's sheet, without people who left the unit and days that match by now. */
export function fromChanges(changes: SheetChange[], sheet: Pick<UnitSheet, "people" | "shifts" | "elsewhere">, base: ReadonlyMap<number, SheetRow>): SheetEdits {
  const people = new Set(sheet.people.map((person) => person.employeeId))
  /** The 值班 of a kept change: as the day has it already, or with the times the unit gives it now. */
  const dutyFor = ({ employeeId, date, duty }: SheetChange) => {
    if (!duty) return undefined
    const own = base.get(employeeId)?.get(date)?.duty
    if (own?.code === duty) return own
    const shift = sheet.shifts.find((item) => item.kind === "duty" && item.code === duty && item.defaults.length > 0)
    return shift ? dutyOf(shift) : { code: duty, start: 0, end: 0 }
  }
  return withEdits(new Map(), base, changes.filter((change) => people.has(change.employeeId)).map((change) => {
    const fields = { code: change.code ?? "", note: change.note }
    const entry: RosterEntry | null = change.kind === null ? belowOf(sheet, change.employeeId, change.date) : change.kind === "off" ? { ...fields, kind: "off", segments: [] }
      : { ...fields, kind: "work", segments: presetSegments({ defaults: change.starts.map((start, index) =>
        ({ start, end: change.ends[index] })) }) }
    return { employeeId: change.employeeId, date: change.date, entry: entry && !entry.unit ? withDuty(entry, dutyFor(change)) : entry }
  }))
}

const editCount = (edits: SheetEdits) => [...edits.values()].reduce((total, row) => total + row.size, 0)
export const editTotals = (edits: SheetEdits) => ({ people: edits.size, days: editCount(edits) })

/** How many cells differ between what is on screen and what was kept. */
export function unsavedCount(edits: SheetEdits, saved: SheetEdits) {
  let count = 0
  for (const id of new Set([...edits.keys(), ...saved.keys()])) {
    const [now, kept] = [edits.get(id), saved.get(id)]
    if (now === kept) continue
    for (const date of new Set([...now?.keys() ?? [], ...kept?.keys() ?? []])) {
      if (!now?.has(date) || !kept?.has(date) || !sameEntry(now.get(date), kept.get(date))) count += 1
    }
  }
  return count
}

export type SheetTotals = { off: number; workMinutes: number; annual?: number; comp?: number }
const leaveMinutes = 480

/** What the last four columns show. 特休 and 補休 are the hours left after the days on screen, and never added together. */
export function personTotals(person: SheetPerson, row: SheetRow, month: string, longLeaves: LongLeave[] | null): SheetTotals {
  const days: RosterDay[] = [...row].map(([date, entry]) => ({ ...entry, date, employeeId: person.employeeId }))
  const away = (day: RosterDay) => Boolean(longLeaveOn(longLeaves ?? undefined, person.employeeId, day.date))
  const left = ({ set, openMinutes }: SheetBalance, code: string) => openMinutes === undefined || set === false ? undefined
    : openMinutes - leaveMinutes * days.filter((day) => day.kind === "off" && day.code === code && !away(day)).length
  return {
    off: days.filter((day) => day.kind === "off" && isPlainDayOff(day.code)).length,
    workMinutes: rosterMonthHours(new Map(days.filter((day) => !away(day)).map((day) => [day.date, day])), month).work,
    annual: left(person.annualLeave, "AL"),
    // 補休 needs no opening balance: overtime earns it.
    comp: left({ ...person.compLeave, set: true }, "CL"),
  }
}

const leaves: Record<string, { label: string; total: "annual" | "comp"; unset: string }> = {
  AL: { label: "特休", total: "annual", unset: "尚未設定特休起始餘額，請洽人事。" },
  CL: { label: "補休", total: "comp", unset: "暫時無法取得補休餘額。" },
}

/** Why a person's 特休 or 補休 does not cover one more day of it. */
export function leaveShortage(person: SheetPerson, row: SheetRow, code: string, month: string, longLeaves: LongLeave[] | null) {
  const leave = leaves[code]
  if (!leave) return undefined
  const left = personTotals(person, row, month, longLeaves)[leave.total]
  if (left === undefined) return { unset: true, message: leave.unset }
  return left < leaveMinutes ? { unset: false, message: `${leave.label}可用 ${hourNumber(left)} 小時，不足一天。` } : undefined
}

/** Hours as the narrow columns hold them: 160, 7.5; nothing recorded reads 未設定 elsewhere. */
export const hourNumber = (minutes: number) => String(Math.round(minutes / 6) / 10)

export const staffingSpans = [
  { label: "白天", hours: "08–16", start: 8 * 60, end: 16 * 60 },
  { label: "小夜", hours: "16–24", start: 16 * 60, end: dayMinutes },
  { label: "大夜", hours: "00–08", start: 0, end: 8 * 60 },
] as const

type AtWork = Pick<UnitSheet, "before" | "longLeaves" | "wholeLeaveDays">
/** The hours of each day a person is at work, the last day of the month before included; 長假 and shifts wholly on leave have none.
 * here: only those worked for this unit, which are the ones that staff it. */
export function workedRanges({ before, longLeaves, wholeLeaveDays }: AtWork, employeeId: number, row: SheetRow, here = false) {
  const days = new Map<string, MinuteRange[]>()
  const add = (date: string, entry: RosterEntry) => {
    if (entry.kind === "work" && !(here && entry.unit) && !longLeaveOn(longLeaves ?? undefined, employeeId, date) && !wholeLeaveOn(wholeLeaveDays, employeeId, date)) {
      days.set(date, segmentRanges(entry.segments))
    }
  }
  for (const day of before) if (day.employeeId === employeeId) add(day.date, day)
  for (const [date, entry] of row) add(date, entry)
  return days
}

/** The fewest people on at once within each span of each day. A break under three hours, as at noon, leaves nobody out. */
export function staffing(rows: ReadonlyMap<number, SheetRow>, sheet: Pick<UnitSheet, "month"> & AtWork) {
  const { month } = sheet
  const people = [...rows].map(([employeeId, row]) =>
    new Map([...workedRanges(sheet, employeeId, row, true)].map(([date, ranges]) => [date, onDuty(ranges)])))
  const within = (days: ReadonlyMap<string, MinuteRange[]>, date: string, start: number, end: number) => [
    ...days.get(date) ?? [],
    ...(days.get(offsetDate(date, -1)) ?? []).map((part) => ({ start: part.start - dayMinutes, end: part.end - dayMinutes })),
  ].map((part) => ({ start: Math.max(start, part.start), end: Math.min(end, part.end) })).filter((part) => part.start < part.end)
  return staffingSpans.map(({ start, end }) => monthDates(month).map((date) =>
    Math.min(...concurrentStaffing(people.map((days) => within(days, date, start, end)), start, end).map((span) => span.count))))
}

/** Whether the sheet has anything to do with 值班: the unit offers one, or someone still has one. Others see nothing of it. */
export const hasDuty = (shifts: RosterShiftType[], rows: Iterable<SheetRow>) =>
  shifts.some((shift) => shift.kind === "duty" && shift.selectable) || [...rows].some((row) => [...row.values()].some((entry) => entry.duty && !entry.unit))

/** How often each person has 值班 in the month, for whichever unit, and how many have it each day for this one, 長假 and shifts wholly on leave aside. */
export function dutyCounts(rows: ReadonlyMap<number, SheetRow>, { month, longLeaves, leaveDays }: Pick<UnitSheet, "month" | "longLeaves" | "leaveDays">) {
  const away = new Set(leaveDays.filter((day) => day.duty).map((day) => `${day.employeeId}/${day.date}`))
  const dates = monthDates(month)
  const days = dates.map(() => 0)
  const people = new Map([...rows].map(([employeeId, row]) => {
    let count = 0
    dates.forEach((date, index) => {
      if (!row.get(date)?.duty || away.has(`${employeeId}/${date}`) || longLeaveOn(longLeaves ?? undefined, employeeId, date)) return
      count += 1
      if (!row.get(date)!.unit) days[index] += 1
    })
    return [employeeId, count] as const
  }))
  return { people, days }
}

/** What to look at again about a person's 值班, by date: someone else has to take it, or it meets their own shifts. */
export function dutyNotices(employeeId: number, row: SheetRow, { before, leaveDays, shifts }: Pick<UnitSheet, "before" | "leaveDays" | "shifts">) {
  const notices = new Map<string, { kind: "leave" | "time"; text: string }>()
  const dayOf = (date: string) => row.get(date) ?? before.find((day) => day.employeeId === employeeId && day.date === date)
  for (const [date, { duty, unit }] of row) {
    // Another unit's is for that unit to hand on.
    if (!duty || unit) continue
    const name = dutyName(duty, shifts)
    if (leaveDays.some((day) => day.duty === "open" && day.employeeId === employeeId && day.date === date)) {
      notices.set(date, { kind: "leave", text: `已請假，${name}請改派` })
      continue
    }
    const text = dutyNotice(dayOf, date, name)
    if (text) notices.set(date, { kind: "time", text })
  }
  return notices
}

/** Every such day of the unit, as 王美惠 12/10: 值班 someone else has to take, and 值班 to check against the person's shifts. */
export function dutyIssues(people: Pick<SheetPerson, "employeeId" | "name">[], rows: ReadonlyMap<number, SheetRow>,
  sheet: Pick<UnitSheet, "before" | "leaveDays" | "shifts">) {
  const issues = people.flatMap(({ employeeId, name }) =>
    [...dutyNotices(employeeId, rows.get(employeeId)!, sheet)].sort(([first], [second]) => first.localeCompare(second))
      .map(([date, notice]) => ({ kind: notice.kind, name, day: shortRosterDate(date) })))
  const list = (kind: "leave" | "time", title: string, after = "") => {
    const groups = noteGroups(issues.filter((issue) => issue.kind === kind).map(({ name, day }) => [name, day]))
    return noteList(groups, title, { total: `${groups.length} 人 ${groups.reduce((total, [, days]) => total + days.length, 0)} 天`, after })
  }
  return { reassign: list("leave", "值班請改派", "已請假"), check: list("time", "值班太近或重疊") }
}

/** What belongs together in a list: a person with days, or a day with its shortages. */
export type NoteGroup = [name: string, items: string[]]
/** A card of the message block: full is the whole of it, and list is there when that is too long for the card, which then only counts. */
export type NoteList = { title: string; detail: string; full: string; list?: NoteGroup[] }

/** Those of one name together, in the order they come. */
export function noteGroups(items: [name: string, item: string][]): NoteGroup[] {
  const groups = new Map<string, string[]>()
  for (const [name, item] of items) groups.set(name, [...groups.get(name) ?? [], item])
  return [...groups]
}

/** Up to three items are named under the title; of more, total tells the number and the rest is for a window of its own. Nothing is
 * cut off. after follows either. */
export function noteList(groups: NoteGroup[], title: string, { total = "", after = "" } = {}): NoteList | undefined {
  if (!groups.length) return
  const said = (text: string) => [text, after].filter(Boolean).join(" ")
  const names = said(groups.map(([name, items]) => `${name} ${items.join("、")}`).join("；"))
  const full = `${title}：${names}`
  return groups.reduce((count, [, items]) => count + items.length, 0) > 3
    ? { title, detail: said(total), full, list: groups } : { title, detail: names, full }
}

/** The days nobody planned, 長假 aside. */
export const blankDates = (row: SheetRow, employeeId: number, month: string, longLeaves: LongLeave[] | null) =>
  monthDates(month).filter((date) => !row.has(date) && !longLeaveOn(longLeaves ?? undefined, employeeId, date))

/** 3/4、3/9–3/12 */
export function dateRuns(dates: string[]) {
  const runs: [string, string][] = []
  for (const date of dates) {
    const last = runs.at(-1)
    if (last && offsetDate(last[1], 1) === date) last[1] = date
    else runs.push([date, date])
  }
  return runs.map(([first, last]) => first === last ? shortRosterDate(first) : `${shortRosterDate(first)}–${shortRosterDate(last)}`).join("、")
}

export type SheetDifference = { person: SheetPerson; days: { date: string; before?: RosterEntry; after?: RosterEntry }[] }

/** The days that differ from the roster before, person by person in the sheet's order. */
export function differences(people: SheetPerson[], before: ReadonlyMap<number, SheetRow>, after: ReadonlyMap<number, SheetRow>,
  month: string): SheetDifference[] {
  return people.flatMap((person) => {
    const [old, now] = [before.get(person.employeeId), after.get(person.employeeId)]
    if (old === now) return []
    const days = monthDates(month).filter((date) => !sameEntry(old?.get(date), now?.get(date)))
      .map((date) => ({ date, before: old?.get(date), after: now?.get(date) }))
    return days.length ? [{ person, days }] : []
  })
}

/** Why the sheet cannot be sent as it stands, when the page can tell. */
export function sendProblem(sheet: UnitSheet, edits: SheetEdits, rows: ReadonlyMap<number, SheetRow>) {
  if (sheet.stage.routeReason) return sheet.stage.routeReason
  if (![...rows.values()].some(plannedHere)) return "請先排定至少一筆班次或休假。"
  if (edits.size || sheet.people.some((person) => person.source === "member")) return undefined
  if (sheet.version?.status === "submitted") return "內容和簽核中的班表相同，不需要重新送出。"
  if (sheet.version?.status === "returned" || sheet.version?.status === "withdrawn") return undefined
  return sheet.effective ? "內容和已生效的班表相同，不需要送出。" : undefined
}

/** People in the order the unit keeps, newcomers last. */
export function inOrder<T extends { employeeId: number }>(people: T[], order: number[] | null | undefined) {
  if (!order?.length) return people
  const place = new Map(order.map((id, index) => [id, index]))
  return [...people].sort((first, second) => (place.get(first.employeeId) ?? order.length) - (place.get(second.employeeId) ?? order.length))
}

/** The list with the item at one place moved to another. */
export function moved<T>(items: T[], from: number, to: number) {
  const next = [...items]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const minutes = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 24 &&
  value.every((minute) => typeof minute === "number" && Number.isInteger(minute) && minute >= 0 && minute < 2 * dayMinutes)
export const sheetChangeLimit = 5000

/** The changes of one month from a request; undefined when any of them is not a cell this page could have made. */
export function parseSheetChanges(value: unknown, month: string): SheetChange[] | undefined {
  if (!Array.isArray(value) || value.length > sheetChangeLimit) return
  const cells = new Set<string>()
  const changes: SheetChange[] = []
  for (const item of value) {
    if (!record(item)) return
    const { employeeId, date, kind, code, note, starts, ends, duty } = item
    if (typeof employeeId !== "number" || !Number.isInteger(employeeId) || employeeId < 1 || employeeId > 2147483647) return
    if (!validRosterDate(date) || !date.startsWith(month + "-") || !minutes(starts) || !minutes(ends) || starts.length !== ends.length) return
    if (note !== null && (typeof note !== "string" || Array.from(note).length > rosterNoteLimit)) return
    if (kind === null ? code !== null || note !== null : typeof code !== "string" || !rosterCodePattern.test(code)) return
    if (kind === "work" ? !starts.length || starts.some((start, index) => start >= ends[index]) : (kind !== "off" && kind !== null) || starts.length > 0) return
    if (duty !== undefined && (kind === null || typeof duty !== "string" || !rosterCodePattern.test(duty))) return
    const key = `${employeeId}/${date}`
    if (cells.has(key)) return
    cells.add(key)
    changes.push({ employeeId, date, kind: kind as SheetChange["kind"], code: code as string | null, note: note?.trim() || null, starts, ends,
      ...duty !== undefined && { duty } })
  }
  return changes
}
