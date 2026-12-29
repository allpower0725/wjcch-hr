import type { Cell, Row, SheetData, SheetOptions } from "write-excel-file/browser"
import { dutyBadge } from "./duty"
import { longLeaveOn, wholeLeaveOn } from "./long-leave"
import {
  dateWeekday, dutyName, monthDates, rangeLabel, rosterDateLabel, rosterShiftFor, segmentRanges, weekdayName,
} from "./roster-calendar"
import type { RosterEntry } from "./roster-draft"
import { shiftBadge, shiftTone, type ShiftTone } from "./roster-view"
import {
  adjustedTimes, hourNumber, personTotals, sameEntry, staffingSpans, type dutyCounts, type SheetCalendar, type SheetPerson, type SheetRow, type UnitSheet,
} from "./unit-sheet"

/** 全單位排班 as it stands on the screen, changes not saved included. */
export type SheetExport = {
  sheet: Pick<UnitSheet, "unit" | "month" | "shifts" | "longLeaves" | "wholeLeaveDays">
  /** In the order on the screen, each with what the badge beside the name says. */
  people: { person: SheetPerson; badge?: string }[]
  rows: ReadonlyMap<number, SheetRow>
  /** What a changed cell differs from. */
  reference: ReadonlyMap<number, SheetRow>
  calendar: SheetCalendar | null
  counts: number[][]
  /** How often each person has 值班 and how many have it each day, where the unit has any. */
  duties?: ReturnType<typeof dutyCounts>
  short: ReadonlyMap<string, string>
  offGaps: ReadonlyMap<number, number>
  /** What the line under the title says, a part each. */
  notes: string[]
  /** The time of the download: 2026-12-25T09:30. */
  at: string
}

/** The colours of shift-chip.module.css. */
const tones: Record<ShiftTone, { backgroundColor?: string; textColor: string }> = {
  day: { backgroundColor: "#DCEBFB", textColor: "#234E7D" },
  evening: { backgroundColor: "#FBE8B5", textColor: "#6B4C05" },
  night: { backgroundColor: "#386DA7", textColor: "#FFFFFF" },
  off: { textColor: "#506477" },
  requested: { backgroundColor: "#CDEBE3", textColor: "#1D5A4D" },
  annual: { backgroundColor: "#F9D8C9", textColor: "#82401F" },
  comp: { textColor: "#82401F" },
  away: { backgroundColor: "#F8E7E4", textColor: "#893A38" },
  duty: { backgroundColor: "#E9E1F7", textColor: "#57408A" },
}
/** Another unit's day, in force until this one plans it. */
const elsewhere = { backgroundColor: "#E9EDF2", textColor: "#506477", borderColor: "#7D90A4", borderStyle: "dashed" } as const
const line = { borderColor: "#9FB3C8", borderStyle: "thin" } as const
const changedLine = { borderColor: "#E08A5C", borderStyle: "thick" } as const
const lacking = { backgroundColor: "#FCECEB", textColor: "#A43D41" }
const middle = { align: "center", alignVertical: "center", ...line } as const
const heading = { ...middle, fontWeight: "bold", wrap: true } as const
const fill = (count: number): Cell[] => Array.from({ length: count }, () => null)

// Excel measures widths in characters; CJK characters take about two.
const textWidth = (text: string) => Array.from(text).reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 2 : 1), 0)
const toneOf = (entry: RosterEntry) => tones[shiftTone(entry.kind, entry.code, segmentRanges(entry.segments))]

/** 全單位班表_血液透析組_202612.xlsx */
export const sheetFileName = ({ unit, month }: Pick<UnitSheet, "unit" | "month">) =>
  `全單位班表_${unit.name.replace(/[\\/:*?"<>|]/g, "_")}_${month.replace("-", "")}.xlsx`

/** One sheet: the month with its totals and staffing, then the shifts' times and the days with times or a note of their own. */
export function sheetExport({ sheet, people, rows, reference, calendar, counts, duties, short, offGaps, notes, at }: SheetExport) {
  const { unit, month, shifts, longLeaves, wholeLeaveDays } = sheet
  const dates = monthDates(month)
  const span = dates.length + (duties ? 6 : 5)
  const holidays = new Set(calendar?.holidays.map((holiday) => holiday.date))
  const dayFill = (date: string, holiday: string, weekend: string, other?: string) =>
    holidays.has(date) ? holiday : dateWeekday(date) % 6 === 0 ? weekend : other
  const wide = (value: string, more: object = {}): Row => [{ value, type: String, columnSpan: span, ...more }, ...fill(span - 1)]
  const monthTitle = `${month.slice(0, 4)}年${Number(month.slice(5))}月`
  const names = people.map(({ person, badge }) => `${person.name}${badge ? `（${badge}）` : ""}`)
  const rowOf = (person: SheetPerson): SheetRow => rows.get(person.employeeId) ?? new Map()

  // One cell holds one colour, so 休 for leave of the whole shift and 值班 are lines of their own under the shift's.
  const linesOf = (person: SheetPerson, date: string) => {
    const entry = rowOf(person).get(date)
    if (!entry) return []
    const onLeave = entry.kind === "work" && !longLeaveOn(longLeaves ?? undefined, person.employeeId, date) &&
      wholeLeaveOn(wholeLeaveDays, person.employeeId, date)
    return [shiftBadge(entry, false), ...onLeave ? ["休"] : [], ...entry.duty ? [dutyBadge(dutyName(entry.duty, shifts))] : []]
  }
  const rowHeight = (person: SheetPerson) => 10 + 12 * Math.max(1, ...dates.map((date) => linesOf(person, date).length))
  const cells = (person: SheetPerson) => dates.map((date): Cell => {
    const entry = rowOf(person).get(date)
    const lines = linesOf(person, date)
    const away = !entry && longLeaveOn(longLeaves ?? undefined, person.employeeId, date)
    const tone = entry ? entry.unit ? elsewhere : toneOf(entry) : away ? tones.away : undefined
    return {
      value: entry ? lines.join("\n") : away ? "假" : undefined, type: String, fontWeight: "bold", ...middle, ...lines.length > 1 && { wrap: true },
      backgroundColor: dayFill(date, "#FDF1EC", "#EFF6FD"), ...tone && Object.fromEntries(Object.entries(tone).filter(([, color]) => color)),
      ...!sameEntry(entry, reference.get(person.employeeId)?.get(date)) && changedLine,
    }
  })
  const totals = (person: SheetPerson): Cell[] => {
    const { off, workMinutes, annual, comp } = personTotals(person, rowOf(person), month, longLeaves)
    const base = { ...middle, backgroundColor: "#F7FBFF" }
    const hours = (minutes: number | undefined): Cell => minutes === undefined ? { value: "未設定", type: String, ...base }
      : { value: Number(hourNumber(minutes)), type: Number, ...base, ...minutes < 0 && lacking }
    return [{ value: `${off}${calendar ? `/${calendar.daysOff}` : ""}`, type: String, ...base, ...offGaps.has(person.employeeId) && lacking },
      hours(workMinutes), ...duties ? [{ value: duties.people.get(person.employeeId) ?? 0, type: Number, ...base }] : [], hours(annual), hours(comp)]
  }

  const planned = (person: SheetPerson) => [...rowOf(person).values()].filter((entry) => !entry.unit)
  const used = new Set(people.flatMap(({ person }) => planned(person).map((entry) => rosterShiftFor(entry, shifts)?.id)))
  const timed = shifts.filter((shift) => shift.kind === "work" && shift.defaults.length > 0 && (shift.selectable || used.has(shift.id)))
  const heldDuty = new Set(people.flatMap(({ person }) => planned(person).map((entry) => entry.duty?.code)))
  const dutyTypes = shifts.filter((shift) => shift.kind === "duty" && shift.defaults.length > 0 && (shift.selectable || heldDuty.has(shift.code)))
  // The times of another unit's shifts, once each.
  const others = [...new Set(people.flatMap(({ person }) => [...rowOf(person).values()].flatMap((entry) => entry.unit && entry.kind === "work"
    ? [`${entry.unit}　${shiftBadge(entry, false)}　${segmentRanges(entry.segments).map(rangeLabel).join("、")}`] : [])))].sort()
  const own = people.flatMap(({ person }) => dates.flatMap((date): Row[] => {
    const entry = rowOf(person).get(date)
    const times = adjustedTimes(entry, shifts)
    if (!entry || entry.unit || !times && !entry.note) return []
    const text = [rosterDateLabel(date), shiftBadge(entry, false), times?.map(rangeLabel).join("、"), entry.note].filter(Boolean).join("　")
    return [[{ value: person.name, type: String, fontWeight: "bold" }, { value: text, type: String, columnSpan: span - 1 }, ...fill(span - 2)]]
  }))

  const said = notes.join("・")
  const data: SheetData = [
    wide(`${unit.name}　${monthTitle}　全單位班表`, { fontWeight: "bold", fontSize: 14 }),
    // Long lists are written out: the line grows as high as they need.
    wide(said, { fontWeight: "bold", textColor: "#1D5A4D", wrap: true, alignVertical: "center", height: 17 * Math.ceil(textWidth(said) / (dates.length * 5)) }),
    wide(`下載時間 ${at.replaceAll("-", "/").replace("T", " ")}`, { textColor: "#506477" }),
    [{ value: "人員", type: String, height: 34, backgroundColor: "#E0EDFC", ...heading },
      ...dates.map((date): Cell => ({ value: `${Number(date.slice(8))}\n${weekdayName(date)}`, type: String,
        backgroundColor: dayFill(date, "#F9DCD0", "#DFECFA", "#F0F6FD"), ...heading })),
      ...["休假\n天", "工時\n小時", ...duties ? ["值班\n次"] : [], "特休\n小時", "補休\n小時"].map((value): Cell => ({ value, type: String, backgroundColor: "#E0EDFC", ...heading }))],
    ...people.map(({ person }, index): Row => [
      { value: names[index], type: String, height: rowHeight(person), fontWeight: "bold", alignVertical: "center", ...line }, ...cells(person), ...totals(person)]),
    ...staffingSpans.map(({ label, hours }, index): Row => [
      { value: `${label} ${hours}`, type: String, backgroundColor: "#F0F6FD", fontWeight: "bold", ...line },
      ...counts[index].map((value, day): Cell => ({ value, type: Number, backgroundColor: "#F0F6FD", fontWeight: "bold", ...middle,
        ...short.has(`${index}/${dates[day]}`) && lacking }))]),
    ...duties ? [[{ value: "值班", type: String, backgroundColor: "#F0F6FD", textColor: "#57408A", fontWeight: "bold", ...line },
      ...duties.days.map((value): Cell => ({ value, type: Number, fontWeight: "bold", ...middle,
        ...value ? { backgroundColor: "#F0F6FD", textColor: "#57408A" } : lacking }))] as Row] : [],
    ...timed.length || dutyTypes.length ? [[], wide("班別時段", { fontWeight: "bold" }), ...timed.map((shift): Row => [
      { value: shift.code, type: String, fontWeight: "bold", ...middle, ...tones[shiftTone("work", shift.code, shift.defaults)] },
      { value: shift.defaults.map(rangeLabel).join("、"), type: String, columnSpan: span - 1 }, ...fill(span - 2)]),
    ...dutyTypes.map((shift): Row => [{ value: dutyBadge(shift.name), type: String, fontWeight: "bold", ...middle, ...tones.duty },
      { value: `${shift.name}　${shift.defaults.map(rangeLabel).join("、")}`, type: String, columnSpan: span - 1 }, ...fill(span - 2)])] : [],
    ...others.length ? [[], wide("原單位的班（灰底）", { fontWeight: "bold" }), ...others.map((text) => wide(text))] : [],
    ...own.length ? [[], wide("微調時段與備註", { fontWeight: "bold" }), ...own] : [],
  ]
  const code = Math.max(3, ...people.flatMap(({ person }) => [...rowOf(person).values()].map((entry) => textWidth(shiftBadge(entry, false)))))
  const options: SheetOptions<Blob> = {
    sheet: monthTitle, orientation: "landscape", stickyRowsCount: 4, stickyColumnsCount: 1,
    columns: [{ width: Math.min(30, Math.max(13, ...names.map((name) => textWidth(name) + 2))) },
      ...dates.map(() => ({ width: code + 2 })), ...fill(duties ? 5 : 4).map(() => ({ width: 8 }))],
  }
  return { data, options }
}

/** Makes the file in the browser, from what the screen holds, and hands it over as a download. */
export async function downloadSheet(content: SheetExport) {
  const { default: writeXlsxFile } = await import("write-excel-file/browser")
  const { data, options } = sheetExport(content)
  await writeXlsxFile(data, options, { fontFamily: "Microsoft JhengHei", fontSize: 11 }).toFile(sheetFileName(content.sheet))
}
