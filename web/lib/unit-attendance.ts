import { dayBadges, dayIssues, onLeaveThroughout, monthEnd, validAttendanceMonth, withLongLeaves, type AttendanceDay,
  type DayBadge, type DayIssue, type MyAttendance } from "./attendance"
import type { EmployeeUnit } from "./employee-maintenance"
import type { LongLeave } from "./long-leave"
import { offsetDate } from "./roster-calendar"
import { validRosterDate } from "./roster-draft"

/** Someone in the units the viewer looks after. */
export type UnitAttendanceEmployee = {
  employeeId: number
  employeeNo: string
  name: string
  unitId: number
  unit: string
  jobTitle: string | null
  /** 留職停薪 */
  onLeave: boolean
}

/** Their attendance on the dates read, judged as 打卡紀錄 shows it to them. */
export type UnitAttendancePerson = UnitAttendanceEmployee & Pick<MyAttendance, "hasAccount" | "exempt" | "syncedAt" | "days"> & {
  /** An effective roster holds a day of theirs in the month. */
  rostered: boolean
  longLeaves: LongLeave[]
}

export type UnitAttendance = {
  today: string
  /** The months that can be opened. */
  firstMonth: string
  lastMonth: string
  first: string
  last: string
  /** The unit picked, or null for every unit in the scope. */
  unitId: number | null
  /** The units in the scope that have staff and those above them, in tree order. */
  units: EmployeeUnit[]
  people: UnitAttendancePerson[]
}

export type UnitPersonAttendance = { employee: UnitAttendanceEmployee; attendance: MyAttendance }

export type UnitDayRow = { person: UnitAttendancePerson; day: AttendanceDay }
export type UnitDay = {
  /** Late, early or short of a punch: missing punches first, then late arrivals, then early leaves. */
  attention: UnitDayRow[]
  /** Everyone else with a shift not taken off by leave. */
  working: UnitDayRow[]
  /** Days off and leave, then those without an effective roster this month. */
  away: UnitDayRow[]
  /** attention, working, off and unrostered count people, working including those in attention; the rest count problems. */
  counts: { attention: number; working: number; off: number; unrostered: number; missing: number; late: number; early: number }
}

const urgency: Record<DayIssue, number> = { missing_in: 0, missing_out: 0, late: 1, early: 2 }

/** Nothing says whether the person works that day: no effective roster in the month, no leave. */
const unrostered = ({ person, day }: UnitDayRow) => !day.shift && !day.longLeave && !person.onLeave && !person.rostered

/** One day of everyone, sorted into who needs a look, who else works and who is away. People arrive by employee number. */
export function groupDay(people: UnitAttendancePerson[], date: string): UnitDay {
  const attention: (UnitDayRow & { rank: number })[] = []
  const working: UnitDayRow[] = []
  const off: UnitDayRow[] = []
  const unknown: UnitDayRow[] = []
  const counts = { attention: 0, working: 0, off: 0, unrostered: 0, missing: 0, late: 0, early: 0 }
  for (const person of people) {
    const day = withLongLeaves(person.days, person.longLeaves).find((item) => item.date === date) ?? { date, punches: [] }
    const row = { person, day }
    const issues = dayIssues(day)
    for (const issue of issues) counts[issue === "late" || issue === "early" ? issue : "missing"] += 1
    if (issues.length) attention.push({ ...row, rank: Math.min(...issues.map((issue) => urgency[issue])) })
    else if (day.shift?.kind === "work" && !onLeaveThroughout(day.shift)) working.push(row)
    else (unrostered(row) ? unknown : off).push(row)
  }
  counts.attention = attention.length
  counts.working = attention.length + working.length
  counts.off = off.length
  counts.unrostered = unknown.length
  // The sort is stable, so equal ranks stay by employee number.
  return { attention: attention.sort((first, second) => first.rank - second.rank), working, away: [...off, ...unknown], counts }
}

/** The badges beside a person: 打卡紀錄's for the day, saying why when there is no shift and marking a missing account. */
export function rowBadges({ person, day }: UnitDayRow): DayBadge[] {
  if (!day.shift && !day.longLeave) {
    return [{ label: person.onLeave ? "留職停薪" : person.rostered ? "未排班" : "班表未生效", tone: "neutral" }]
  }
  const badges = dayBadges(day, person.exempt)
  const unlinked: DayBadge = { label: "未設定打卡帳號", tone: "notice" }
  const judged = day.shift?.kind === "work" && !onLeaveThroughout(day.shift) && !person.exempt
  return judged && !person.hasAccount && !badges.some((badge) => badge.label === unlinked.label) ? [...badges, unlinked] : badges
}

/** How far everyone's punches have come in: the earliest of their times, or null when no one has a punch account. */
export function earliestSync(people: Pick<UnitAttendancePerson, "syncedAt">[]) {
  return people.reduce<string | null>((earliest, { syncedAt }) =>
    syncedAt && (!earliest || Date.parse(syncedAt) < Date.parse(earliest)) ? syncedAt : earliest, null)
}

/** The page's address: the unit and the day stay in it while a person is open, so going back returns to them. */
export function unitAttendanceHref({ unit, date, person, month }: {
  unit?: number | null
  date?: string
  person?: number
  month?: string
}) {
  const query = new URLSearchParams()
  if (unit) query.set("unit", String(unit))
  if (date) query.set("date", date)
  if (person) query.set("person", String(person))
  if (month) query.set("month", month)
  return `/unit-attendance${query.size ? `?${query}` : ""}`
}

type Query = Partial<Record<string, string | string[]>>

/** What the address asks for, today and its month when it does not say, or undefined when it cannot be read. */
export function parseUnitAttendanceQuery(query: Query, today: string) {
  const id = (value: Query[string]) => value === undefined ? null
    : typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2_147_483_647 ? Number(value) : undefined
  const unit = id(query.unit)
  const person = id(query.person)
  const date = query.date ?? today
  if (unit === undefined || person === undefined || !validRosterDate(date)) return
  const month = query.month ?? date.slice(0, 7)
  return validAttendanceMonth(month) ? { unit, date, person, month } : undefined
}

/** The first and the last day that can be opened. */
export const dayRange = ({ firstMonth, lastMonth }: Pick<UnitAttendance, "firstMonth" | "lastMonth">) =>
  ({ min: `${firstMonth}-01`, max: monthEnd(lastMonth) })

/** 今天, 昨天 or 明天, or null for any other day. */
export function dayHeadline(date: string, today: string) {
  return date === today ? "今天" : date === offsetDate(today, -1) ? "昨天" : date === offsetDate(today, 1) ? "明天" : null
}
