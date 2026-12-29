import { dateWeekday, dayMinutes, monthDates, offsetDate, punchGapMinutes, shortRange, shortRosterDate, type MinuteRange } from "./roster-calendar"
import { isPlainDayOff, plainDayOff } from "./roster-days-off"

/** 自動排班: what a unit sets for it, what is taken from its rosters so far, and what is short on a roster. */

/** need: people for Monday to Sunday, then for holidays. Minutes count from the day's midnight, at most to the next one. */
export type AutoSpan = MinuteRange & { need: number[] }
/** rotate: the shifts are chosen; fixed: one shift on every working day; skip: left as it is. */
export type AutoMode = "rotate" | "fixed" | "skip"
export type AutoPerson = { employeeId: number; mode: AutoMode; codes: string[] }
export type AutoSetting = {
  spans: AutoSpan[]
  /** The most days worked in a row. */
  maxRun: number
  /** The least minutes between two shifts. */
  minRest: number
  people: AutoPerson[]
}
/** A day as it was planned: no times for a day off. */
export type AutoDay = { employeeId: number; date: string; code: string; ranges: MinuteRange[] }
export type AutoShift = { code: string; ranges: MinuteRange[] }
/** A day it filled. */
export type AutoFilled = { employeeId: number; date: string; code: string }
export type AutoShortage = { date: string; start: number; end: number; missing: number }

export const autoLimits = { spans: 12, need: 99, run: 31, restHours: 24, daysOff: 31 }
export const needLabels = ["一", "二", "三", "四", "五", "六", "日", "假日"]
export const autoModeLabels: Record<AutoMode, string> = { rotate: "輪班", fixed: "固定班", skip: "不自動排" }

export const needIndex = (date: string, holidays: ReadonlySet<string>) => holidays.has(date) ? 7 : (dateWeekday(date) + 6) % 7
export const spanLabel = (span: MinuteRange) => shortRange(span)

/** The times someone is on duty for: a break too short to punch for does not take them off. */
export function onDuty(ranges: MinuteRange[]): MinuteRange[] {
  const parts: MinuteRange[] = []
  for (const range of [...ranges].sort((first, second) => first.start - second.start)) {
    const last = parts.at(-1)
    if (last && range.start - last.end < punchGapMinutes) last.end = Math.max(last.end, range.end)
    else parts.push({ ...range })
  }
  return parts
}

export const covers = (parts: MinuteRange[], start: number, end: number) => parts.some((part) => part.start <= start && part.end >= end)
export const workMinutes = (ranges: MinuteRange[]) => ranges.reduce((total, { start, end }) => total + end - start, 0)

/** The stretches of a span within which nobody comes or goes, given every time shifts start or end. */
export function stretches(span: MinuteRange, shifts: Iterable<MinuteRange[]>): MinuteRange[] {
  const cuts = new Set([span.start, span.end])
  for (const ranges of shifts) {
    for (const part of onDuty(ranges)) {
      for (const minute of [part.start, part.end, part.start - dayMinutes, part.end - dayMinutes]) {
        if (minute > span.start && minute < span.end) cuts.add(minute)
      }
    }
  }
  const sorted = [...cuts].sort((first, second) => first - second)
  return sorted.slice(1).map((end, index) => ({ start: sorted[index], end }))
}

/** Someone's shifts by date. */
export type AutoRow = ReadonlyMap<string, MinuteRange[]>

/** Where the roster has fewer people than the unit needs. The month's first hours are left out while nobody's night before is known. */
export function shortages(rows: Iterable<AutoRow>, setting: Pick<AutoSetting, "spans">, month: string, holidays: ReadonlySet<string>): AutoShortage[] {
  const people = [...rows]
  const dates = monthDates(month)
  const before = offsetDate(dates[0], -1)
  const known = people.some((row) => row.has(before))
  const shifts = people.flatMap((row) => [...row.values()])
  const found: AutoShortage[] = []
  for (const date of dates) {
    const today = people.flatMap((row) => { const ranges = row.get(date); return ranges ? [onDuty(ranges)] : [] })
    const carried = people.flatMap((row) => { const ranges = row.get(offsetDate(date, -1)); return ranges ? [onDuty(ranges)] : [] })
    for (const span of setting.spans) {
      const need = span.need[needIndex(date, holidays)]
      if (!need) continue
      let missing = 0
      for (const { start, end } of stretches(span, shifts)) {
        if (date === dates[0] && !known && shifts.some((ranges) => covers(onDuty(ranges), start + dayMinutes, end + dayMinutes))) continue
        const count = today.filter((parts) => covers(parts, start, end)).length +
          carried.filter((parts) => covers(parts, start + dayMinutes, end + dayMinutes)).length
        missing = Math.max(missing, need - count)
      }
      if (missing > 0) found.push({ date, start: span.start, end: span.end, missing })
    }
  }
  return found
}

export const shortageText = ({ date, missing, ...span }: AutoShortage) => `${shortRosterDate(date)} ${spanLabel(span)} 少 ${missing} 人`

const median = (values: number[]) => [...values].sort((first, second) => first - second)[Math.floor(values.length / 2)] ?? 0

const grouped = (days: AutoDay[]) => {
  const rows = new Map<number, Map<string, AutoDay>>()
  for (const day of days) {
    const row = rows.get(day.employeeId) ?? new Map<string, AutoDay>()
    row.set(day.date, day)
    rows.set(day.employeeId, row)
  }
  return rows
}

/** The spans and headcounts the rosters so far show. */
function suggestedSpans(history: AutoDay[], shifts: AutoShift[], holidays: ReadonlySet<string>): AutoSpan[] {
  const worked = history.filter((day) => day.ranges.length).map((day) => ({ ...day, parts: onDuty(day.ranges) }))
  const weights = new Map<number, number>([[0, Infinity], [dayMinutes, Infinity]])
  const source = worked.length ? worked.map((day) => day.parts) : shifts.map((shift) => onDuty(shift.ranges))
  for (const parts of source) {
    for (const part of parts) for (const minute of [part.start % dayMinutes, part.end % dayMinutes]) weights.set(minute, (weights.get(minute) ?? 0) + 1)
  }
  const cuts = [...weights].filter(([, weight]) => weight >= source.length * 0.05).sort(([first], [second]) => first - second)
  // An hour or less between two of them is one crew coming a little earlier than another: the more usual time stands for both.
  for (let index = 1; index < cuts.length;) {
    if (cuts[index][0] - cuts[index - 1][0] > 60) index += 1
    else { cuts.splice(cuts[index][1] > cuts[index - 1][1] ? index - 1 : index, 1); index = Math.max(1, index - 1) }
  }
  const dates = [...new Set(history.map((day) => day.date))]
  const byDate = new Map(dates.map((date) => [date, [] as MinuteRange[][]]))
  for (const { date, parts } of worked) {
    byDate.get(date)!.push(parts)
    byDate.get(offsetDate(date, 1))?.push(parts.map((part) => ({ start: part.start - dayMinutes, end: part.end - dayMinutes })))
  }
  const spans = cuts.slice(1).map(([end], index): AutoSpan => {
    const span = { start: cuts[index][0], end }
    const middle = (span.start + span.end) / 2
    const counts = needLabels.map((): number[] => [])
    for (const [date, crew] of byDate) counts[needIndex(date, holidays)].push(crew.filter((parts) => covers(parts, middle, middle + 1)).length)
    const need = counts.map(median)
    if (!counts[7].length) need[7] = need[6]
    return { ...span, need }
  })
  const merged: AutoSpan[] = []
  for (const span of spans) {
    const last = merged.at(-1)
    if (last && last.end === span.start && last.need.join() === span.need.join()) last.end = span.end
    else merged.push({ ...span })
  }
  const useful = worked.length ? merged.filter((span) => span.need.some(Boolean)) : spans
  return (useful.length ? useful : [{ start: 480, end: 960, need: needLabels.map(() => 0) }]).slice(0, autoLimits.spans)
}

/** How someone usually works: which shifts, and whether it is always the same one on working days. */
function suggestedPerson(employeeId: number, days: AutoDay[], selectable: ReadonlySet<string>): AutoPerson {
  const worked = days.filter((day) => day.ranges.length && selectable.has(day.code))
  const counts = new Map<string, number>()
  for (const day of worked) counts.set(day.code, (counts.get(day.code) ?? 0) + 1)
  const sorted = [...counts].sort(([, first], [, second]) => second - first)
  const weekend = worked.filter((day) => dateWeekday(day.date) % 6 === 0).length
  if (worked.length >= 10 && sorted[0][1] >= worked.length * 0.9 && weekend <= worked.length * 0.05) {
    return { employeeId, mode: "fixed", codes: [sorted[0][0]] }
  }
  return { employeeId, mode: "rotate", codes: sorted.filter(([, count]) => count >= Math.max(3, worked.length * 0.05)).map(([code]) => code) }
}

function suggestedRules(rows: Iterable<ReadonlyMap<string, AutoDay>>) {
  const runs: number[] = []
  const rests: number[] = []
  for (const row of rows) {
    for (const [date, day] of row) {
      if (!day.ranges.length) continue
      const next = row.get(offsetDate(date, 1))
      if (next?.ranges.length) {
        rests.push(Math.min(...next.ranges.map((range) => range.start)) + dayMinutes - Math.max(...day.ranges.map((range) => range.end)))
      }
      if (row.get(offsetDate(date, -1))?.ranges.length) continue
      let run = 1
      while (row.get(offsetDate(date, run))?.ranges.length) run += 1
      runs.push(run)
    }
  }
  // What the unit does but for one time in fifty, within the usual six days and eleven hours.
  const usual = (values: number[], share: number) => [...values].sort((first, second) => first - second)[Math.floor((values.length - 1) * share)]
  const maxRun = runs.length ? Math.min(6, Math.max(5, usual(runs, 0.98))) : 5
  const minRest = rests.length ? Math.min(660, Math.max(480, Math.floor(usual(rests, 0.02) / 30) * 30)) : 660
  return { maxRun, minRest }
}

/** The unit's setting for the people it has now, filled in from its rosters where nothing was set; suggested when nothing was. */
export function completeSetting(saved: AutoSetting | null, people: number[], shifts: AutoShift[], history: AutoDay[],
  holidays: ReadonlySet<string>): { setting: AutoSetting; suggested: boolean } {
  const rows = grouped(history)
  const selectable = new Set(shifts.map((shift) => shift.code))
  const known = new Map(saved?.people.map((person) => [person.employeeId, person]))
  return {
    suggested: !saved,
    setting: {
      spans: saved?.spans ?? suggestedSpans(history, shifts, holidays),
      ...saved ? { maxRun: saved.maxRun, minRest: saved.minRest } : suggestedRules(rows.values()),
      people: people.map((id) => {
        const person = known.get(id)
        return person ? { ...person, codes: person.codes.filter((code) => selectable.has(code)) }
          : suggestedPerson(id, [...rows.get(id)?.values() ?? []], selectable)
      }),
    },
  }
}

/** The dates of the month someone is there to be planned: employed, and not on 長假. */
export function plannableDates(month: string, employment: { from: string | null; to: string | null } | undefined, away: (date: string) => boolean) {
  return monthDates(month).filter((date) => (!employment?.from || date >= employment.from) && (!employment?.to || date <= employment.to) && !away(date))
}

/** The month's days off for someone there all of it, or their share of them. */
export const suggestedDaysOff = (daysOff: number, plannable: number, days: number) => Math.round(daysOff * plannable / days)

export type AutoInput = {
  month: string
  setting: AutoSetting
  shifts: AutoShift[]
  holidays: ReadonlySet<string>
  people: {
    employeeId: number
    /** The least 一般休假 and 預約休 the month holds. */
    daysOff: number
    /** Days planned already, and the end of the month before. */
    row: ReadonlyMap<string, AutoDay>
    /** Those of them worked for another unit: they count for the person and staff nothing here. */
    elsewhere?: ReadonlySet<string>
    /** Days to fill. */
    open: string[]
    /** How often they worked each shift lately. */
    past: Readonly<Record<string, number>>
  }[]
}

export const isAutoDayOff = (code: string) => isPlainDayOff(code)
export const autoDayOff = plainDayOff

/** The days a plan leaves of the unit's rules that it could have kept: none, or the plan is not used. */
export function brokenRules(input: AutoInput, filled: AutoFilled[]) {
  const { setting } = input
  const shifts = new Map(input.shifts.map((shift) => [shift.code, shift.ranges]))
  const dates = monthDates(input.month)
  const plans = new Map<number, Map<string, string>>()
  for (const { employeeId, date, code } of filled) plans.set(employeeId, (plans.get(employeeId) ?? new Map()).set(date, code))
  const broken: string[] = []
  for (const person of input.people) {
    const plan = plans.get(person.employeeId) ?? new Map<string, string>()
    const rule = setting.people.find((item) => item.employeeId === person.employeeId)
    const open = new Set(person.open)
    const at = (date: string) => plan.has(date) ? shifts.get(plan.get(date)!) ?? [] : person.row.get(date)?.ranges ?? []
    let off = 0
    for (const date of dates) if (isAutoDayOff(plan.get(date) ?? person.row.get(date)?.code ?? "")) off += 1
    if (rule?.mode === "rotate" && plan.size && off < person.daysOff && [...plan.values()].some((code) => !isAutoDayOff(code))) {
      broken.push(`${person.employeeId} days off`)
    }
    for (const [date, code] of plan) {
      if (!open.has(date)) broken.push(`${person.employeeId} ${date} taken`)
      if (isAutoDayOff(code)) continue
      if (!rule?.codes.includes(code) || !shifts.has(code)) broken.push(`${person.employeeId} ${date} shift`)
      if (rule?.mode !== "rotate") continue
      const [last, next] = [at(offsetDate(date, -1)), at(offsetDate(date, 1))]
      if (last.length && restBetween(last, at(date)) < setting.minRest || next.length && restBetween(at(date), next) < setting.minRest) {
        broken.push(`${person.employeeId} ${date} rest`)
      }
      let run = 1
      let from = offsetDate(date, -1)
      while (at(from).length) { run += 1; from = offsetDate(from, -1) }
      let to = offsetDate(date, 1)
      while (at(to).length) { run += 1; to = offsetDate(to, 1) }
      if (run > setting.maxRun) broken.push(`${person.employeeId} ${date} run`)
    }
  }
  return broken
}

/** Minutes from the end of one day's shift to the start of the next day's. */
export const restBetween = (first: MinuteRange[], next: MinuteRange[]) =>
  Math.min(...next.map((range) => range.start)) + dayMinutes - Math.max(...first.map((range) => range.end))

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
const codePattern = /^[A-Z][A-Z0-9:-]{0,11}$/

/** What keeps a setting from being kept, in the words the form shows. */
export function settingIssue(setting: Pick<AutoSetting, "spans" | "maxRun" | "minRest">) {
  const spans = [...setting.spans].sort((first, second) => first.start - second.start)
  if (!spans.length) return "請至少設定一個時段。"
  if (spans.some((span) => span.start >= span.end)) return "時段的結束時間須晚於開始時間。"
  if (spans.some((span, index) => index > 0 && span.start < spans[index - 1].end)) return "時段互相重疊。請調整時間。"
  if (spans.some((span) => !span.need.every((need) => whole(need, 0, autoLimits.need)))) return `需要人數請填 0 到 ${autoLimits.need}。`
  if (!spans.some((span) => span.need.some(Boolean))) return "請填寫各時段需要的人數。"
  if (!whole(setting.maxRun, 1, autoLimits.run)) return `連續上班天數請填 1 到 ${autoLimits.run}。`
  if (!whole(setting.minRest, 0, autoLimits.restHours * 60)) return `兩班之間的休息請填 0 到 ${autoLimits.restHours} 小時。`
}

export function parseAutoSetting(value: unknown): AutoSetting | undefined {
  if (!record(value) || !Array.isArray(value.spans) || value.spans.length > autoLimits.spans || !Array.isArray(value.people) || value.people.length > 1000) return
  const spans: AutoSpan[] = []
  for (const span of value.spans) {
    if (!record(span) || !whole(span.start, 0, dayMinutes) || !whole(span.end, 0, dayMinutes) || !Array.isArray(span.need) || span.need.length !== needLabels.length) return
    spans.push({ start: span.start, end: span.end, need: span.need as number[] })
  }
  const people: AutoPerson[] = []
  for (const person of value.people) {
    if (!record(person) || !whole(person.employeeId, 1, 2147483647) || typeof person.mode !== "string" || !Object.hasOwn(autoModeLabels, person.mode) ||
      !Array.isArray(person.codes) || person.codes.length > 50 || !person.codes.every((code) => typeof code === "string" && codePattern.test(code))) return
    people.push({ employeeId: person.employeeId, mode: person.mode as AutoMode, codes: [...new Set(person.codes as string[])] })
  }
  if (new Set(people.map((person) => person.employeeId)).size !== people.length) return
  const setting = { spans: spans.sort((first, second) => first.start - second.start), maxRun: value.maxRun as number, minRest: value.minRest as number, people }
  return settingIssue(setting) ? undefined : setting
}
