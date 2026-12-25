import { monthEnd, monthLabel, validAttendanceMonth } from "./attendance"
import type { EmployeeUnit } from "./employee-maintenance"
import type { LeaveType } from "./leave-request"
import { clockTime, dayMinutes, type MinuteRange } from "./roster-calendar"

/** One code worked at one set of times: a shift changed for the day has a line of its own under the same code. */
export type PersonShift = { code: string; name: string; sort: number; times: MinuteRange[]; dates: string[] }

export type ReportPerson = {
  employeeId: number
  employeeNo: string
  name: string
  /** The dates of service where they start or end inside the month. */
  joined: string | null
  resigned: string | null
  shifts: PersonShift[]
  /** 值班, counted by the time beside the shifts; left out for someone who had none. */
  duties?: PersonShift[]
  leave: { date: string; types: LeaveType[] }[]
  annual: string[]
  comp: string[]
  off: string[]
  /** Dates without a rostered day. */
  blank: string[]
}

/** The people whose rosters of the month belong to the unit. */
export type ReportGroup = { unitId: number; unit: string; people: ReportPerson[] }

export type UnrosteredPerson = { employeeId: number; employeeNo: string; name: string; unit: string; onLeave: boolean; longLeave: boolean }

export type MonthlyReport = {
  today: string
  month: string
  firstMonth: string
  lastMonth: string
  /** The unit picked, or null for the whole hospital. */
  unitId: number | null
  units: EmployeeUnit[]
  groups: ReportGroup[]
  unrostered: UnrosteredPerson[]
}

export type ReportFailure = { status: number; error: string }

/** A code the unit worked in the month, with every set of times rostered under it, the most used first. */
export type ShiftColumn = { code: string; name: string; times: { ranges: MinuteRange[]; count: number }[]; count: number }

export const restColumns = [["off", "休假"], ["annual", "特休"], ["comp", "補休"], ["leave", "請假"], ["blank", "未排"]] as const
export type RestKind = (typeof restColumns)[number][0]

/** 08:00–12:00, 16:00–24:00, 20:00–08:00. */
export const timeRange = ({ start, end }: MinuteRange) => `${clockTime(start)}–${end === dayMinutes ? "24:00" : clockTime(end)}`
export const timeRanges = (ranges: MinuteRange[]) => ranges.length ? ranges.map(timeRange) : ["未設定時段"]

/** 值班 usually starts after midnight, on the day after the one it is planned on: 次日 00:00–08:00. */
export const dutyRanges = (ranges: MinuteRange[]) => ranges.map(({ start, end }) => start < dayMinutes ? timeRange({ start, end })
  : `次日 ${timeRange({ start: start - dayMinutes, end: end - dayMinutes })}`)

function columnsOf(list: PersonShift[], label: typeof timeRanges): ShiftColumn[] {
  const columns = new Map<string, ShiftColumn & { sort: number }>()
  for (const { code, name, sort, times, dates } of list) {
    const column = columns.get(code) ?? { code, name, sort, times: [], count: 0 }
    columns.set(code, column)
    column.sort = Math.min(column.sort, sort)
    column.count += dates.length
    const same = column.times.find(({ ranges }) => label(ranges).join() === label(times).join())
    if (same) same.count += dates.length
    else column.times.push({ ranges: times, count: dates.length })
  }
  return [...columns.values()].sort((first, second) => first.sort - second.sort || first.code.localeCompare(second.code))
    .map(({ code, name, times, count }) => ({ code, name, count, times: times.sort((first, second) => second.count - first.count) }))
}

/** What a unit's table has a column for: only codes worked that month, in the order of the unit's shift types. */
export const shiftColumns = (people: ReportPerson[]) => columnsOf(people.flatMap((person) => person.shifts), timeRanges)
/** The unit's 值班 of the month, a column for each; none where nobody had any. */
export const dutyColumns = (people: ReportPerson[]) => columnsOf(people.flatMap((person) => person.duties ?? []), dutyRanges)

/** The other columns: 未排 only where someone has such a day. */
export const restOf = (people: ReportPerson[]) =>
  restColumns.filter(([kind]) => kind !== "blank" || people.some((person) => person.blank.length))

const dateCount = (list: PersonShift[] = []) => list.reduce((sum, { dates }) => sum + dates.length, 0)
const ofCode = (list: PersonShift[] | undefined, code: string) => list?.filter((shift) => shift.code === code) ?? []
export const codeCount = (person: ReportPerson, code: string) => dateCount(ofCode(person.shifts, code))
export const dutyCount = (person: ReportPerson, code: string) => dateCount(ofCode(person.duties, code))
export const shiftTotal = (person: ReportPerson) => dateCount(person.shifts)
export const dutyTotal = (person: ReportPerson) => dateCount(person.duties)

/** The groups in the order of the hospital's units. */
export function orderGroups({ groups, units }: Pick<MonthlyReport, "groups" | "units">) {
  const place = new Map(units.map((unit, index) => [unit.id, index]))
  return [...groups].sort((first, second) => (place.get(first.unitId) ?? units.length) - (place.get(second.unitId) ?? units.length))
}

export function reportTotals(groups: ReportGroup[]) {
  const people = groups.flatMap((group) => group.people)
  return {
    people: new Set(people.map((person) => person.employeeId)).size,
    shifts: people.reduce((sum, person) => sum + shiftTotal(person), 0),
    leave: people.reduce((sum, person) => sum + person.leave.length, 0),
    duties: people.reduce((sum, person) => sum + dutyTotal(person), 0),
  }
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`
/** Why someone's month is short: 12/5 到職, 12/20 離職. */
export const serviceNote = ({ joined, resigned }: Pick<ReportPerson, "joined" | "resigned">) =>
  [joined && `${shortDate(joined)} 到職`, resigned && `${shortDate(resigned)} 離職`].filter(Boolean).join("、")

type Query = Record<string, string | string[] | undefined>

/** 統計圖表 opens first; 班別統計 is the other view. */
export type ReportView = "charts" | "shifts"
export const reportMetrics = ["hours", "late", "overtime", "balance"] as const
export type ReportMetric = (typeof reportMetrics)[number]

export type ReportQuery = {
  month: string
  /** The unit picked, with those below it, or null for the whole hospital. */
  unit: number | null
  view: ReportView
  /** What the charts measure. */
  metric: ReportMetric
  /** The unit whose people the chart shows one by one. */
  members: number | null
}

function parseUnit(value: string | string[] | undefined) {
  if (value === undefined) return null
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 2_147_483_647) return
  return Number(value)
}

/** What the address asks for; undefined for one that means nothing. */
export function parseReportQuery(query: Query, today: string): ReportQuery | undefined {
  const { month = today.slice(0, 7), view = "charts", item = "hours" } = query
  const unit = parseUnit(query.unit)
  const members = parseUnit(query.members)
  const metric = reportMetrics.find((name) => name === item)
  if (!validAttendanceMonth(month) || unit === undefined || members === undefined || !metric) return
  if (view !== "charts" && view !== "shifts") return
  return { month, unit, view, metric, members }
}

/** This month and the first choices stay out of the address, so the page opened again next month shows that one. */
export function reportQuery({ month, unit, today, view = "charts", metric = "hours", members = null }:
  Pick<ReportQuery, "month" | "unit"> & Partial<ReportQuery> & { today: string }) {
  const params = new URLSearchParams()
  if (view === "shifts") params.set("view", view)
  if (month !== today.slice(0, 7)) params.set("month", month)
  if (unit !== null) params.set("unit", String(unit))
  if (view === "charts") {
    if (metric !== "hours") params.set("item", metric)
    if (members !== null) params.set("members", String(members))
  }
  return params.size ? `?${params}` : ""
}

export type ReportSheet = {
  /** Its name in the file: at most 31 characters, without those Excel refuses, told apart from the others. */
  name: string
  title: string
  columns: ShiftColumn[]
  duties: ShiftColumn[]
  rest: { kind: RestKind; label: string }[]
  rows: { employeeNo: string; name: string; note: string; codes: number[]; total: number; duties: number[]; rest: number[] }[]
}

function sheetNames(units: string[]) {
  const used = new Set<string>()
  return units.map((unit) => {
    const base = unit.replace(/[\\/?*[\]:]/g, " ").replace(/^'+|'+$/g, "").trim() || "單位"
    let name = base.slice(0, 31)
    for (let number = 2; used.has(name.toLowerCase()); number += 1) name = `${base.slice(0, 31 - ` (${number})`.length)} (${number})`
    used.add(name.toLowerCase())
    return name
  })
}

/** 班別統計 as an Excel file holds it: a sheet for each unit, and one of the people without a roster. */
export function buildReportExport(report: MonthlyReport) {
  const groups = orderGroups(report)
  const names = sheetNames([...groups.map((group) => group.unit), "沒有生效班表"])
  const picked = report.units.find((unit) => unit.id === report.unitId)?.name
  const stamp = report.month.replace("-", "")
  // Until the month is over, what is still to come is counted as rostered.
  const note = `依已生效班表計算，資料日期 ${report.today}${report.today < monthEnd(report.month) ? "，含尚未到的日期" : ""}`
  return {
    note,
    fileName: `班別統計_${picked ?? "全院"}_${stamp}.xlsx`,
    asciiName: `shift-report-${stamp}.xlsx`,
    sheets: groups.map((group, index): ReportSheet => {
      const columns = shiftColumns(group.people)
      const duties = dutyColumns(group.people)
      const rest = restOf(group.people)
      return {
        name: names[index],
        title: `${group.unit} ${monthLabel(report.month)}班別統計`,
        columns,
        duties,
        rest: rest.map(([kind, label]) => ({ kind, label })),
        rows: group.people.map((person) => ({
          employeeNo: person.employeeNo, name: person.name, note: serviceNote(person),
          codes: columns.map(({ code }) => codeCount(person, code)), total: shiftTotal(person),
          duties: duties.map(({ code }) => dutyCount(person, code)),
          rest: rest.map(([kind]) => person[kind].length),
        })),
      }
    }),
    unrostered: { name: names[groups.length], title: `${monthLabel(report.month)}沒有生效班表的同仁`, rows: report.unrostered },
  }
}

export type ReportExport = ReturnType<typeof buildReportExport>
export const unrosteredNote = ({ onLeave, longLeave }: UnrosteredPerson) => onLeave ? "留職停薪" : longLeave ? "長假" : ""
