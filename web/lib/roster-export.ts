import { dateWeekday, monthDates, rangeLabel, rosterShiftFor, segmentRanges } from "./roster-calendar"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import type { RosterViewPerson } from "./roster-view"

export type RosterExportRow = { date: string; label: string; weekday: string; weekend: boolean; cells: (string | null)[] }
export type RosterExportLegend = { name: string; times: string }
export type RosterExport = {
  title: string
  generatedAt: string
  sheetName: string
  fileName: string
  columns: string[]
  rows: RosterExportRow[]
  legend: RosterExportLegend[]
}

const weekdays = "日一二三四五六"
const taipeiTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
})

// Legacy entries saved before shift types carry only a code.
const fallbackName = (day: RosterDay) => day.kind === "off" ? "休息日" : day.code === "X" ? "自訂工時" : day.code

// Only days that have taken effect are exported; colleagues' notes never reach the file.
export function buildRosterExport({ unitName, month, people, days, shifts, generatedAt }: {
  unitName: string
  month: string
  people: RosterViewPerson[]
  days: RosterDay[]
  shifts: RosterShiftType[]
  generatedAt: Date
}): RosterExport {
  const dates = monthDates(month)
  const columns = new Map(people.map((person, index) => [person.employeeId, index]))
  const cells = new Map(dates.map((date) => [date, people.map((): string | null => null)]))
  const legend = new Map<string, RosterExportLegend & { order: number; kind: RosterDay["kind"] }>()

  for (const day of days) {
    const row = cells.get(day.date)
    const column = columns.get(day.employeeId)
    if (day.effective !== true || !row || column === undefined) continue
    const shift = rosterShiftFor(day, shifts)
    const name = shift?.name ?? fallbackName(day)
    const times = day.kind === "off" ? "—" : segmentRanges(day.segments).map(rangeLabel).join("、")
    row[column] = name
    const order = shift ? shifts.indexOf(shift) : shifts.length
    legend.set(`${name}\u0000${times}`, { name, times, order, kind: day.kind })
  }

  const [year, monthNumber] = month.split("-").map(Number)
  return {
    title: `${unitName} ${year} 年 ${monthNumber} 月班表（僅含已生效班表）`,
    generatedAt: `下載時間：${taipeiTime.format(generatedAt)}`,
    sheetName: month,
    fileName: `${unitName.replace(/[\\/:*?"<>|]/g, "-")}_${month}_班表.xlsx`,
    columns: people.map((person) => person.name),
    rows: dates.map((date) => ({
      date,
      label: `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`,
      weekday: weekdays[dateWeekday(date)],
      weekend: dateWeekday(date) % 6 === 0,
      cells: cells.get(date) ?? [],
    })),
    legend: [...legend.values()]
      .sort((first, second) => Number(first.kind === "off") - Number(second.kind === "off") ||
        first.order - second.order || first.times.localeCompare(second.times))
      .map(({ name, times }) => ({ name, times })),
  }
}
