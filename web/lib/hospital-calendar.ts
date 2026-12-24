import { lunarLabel, lunarRange, solarTerm } from "./lunar"
import { offsetMonth } from "./roster-calendar"

/** The months the calendar opens and the dates entries may use: the built-in lunar range. */
export const calendarFirstMonth = lunarRange.first.slice(0, 7)
export const calendarLastMonth = lunarRange.last.slice(0, 7)
export const calendarFirstYear = Number(calendarFirstMonth.slice(0, 4))
export const calendarLastYear = Number(calendarLastMonth.slice(0, 4))
export const holidayTitleLimit = 20
export const entryTitleLimit = 40
export const locationLimit = 40
export const contentLimit = 1000
/** An event or announcement runs at most this many days, both ends counted. */
export const longestPeriodDays = 366
export const calendarHours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"))
export const calendarMinutes = ["00", "10", "20", "30", "40", "50"]
export const hoursPerDay = 8

export type CalendarKind = "holiday" | "event" | "announcement"

/** Revision and last change come only to people who may edit; the change is null when made in the database directly. */
type Edited = { revision?: number; updatedAt?: string; updatedBy?: string | null }

export type CalendarHoliday = Edited & { id: number; date: string; title: string }
export type CalendarEntry = Edited & {
  id: number
  kind: "event" | "announcement"
  title: string
  startDate: string
  endDate: string
  startTime: string | null
  endTime: string | null
  location: string | null
  content: string | null
}
export type CalendarOverview = {
  month: string
  today: string
  canEdit: boolean
  holidays: CalendarHoliday[]
  entries: CalendarEntry[]
  result?: { added: number; skipped: number }
}
export type CalendarField = "title" | "startDate" | "endDate" | "startTime" | "endTime" | "location" | "content"
export type FieldErrors = Partial<Record<CalendarField, string>>
export type CalendarError = { status: number; error: string; field?: CalendarField }
export type CalendarResult = CalendarOverview | CalendarError

type Saved = { id: number | null; revision: number | null }
export type HolidayInput = Saved & { kind: "holiday"; title: string; startDate: string }
/** Times are both null for an all-day event. */
export type EventInput = Saved & {
  kind: "event"
  title: string
  startDate: string
  endDate: string
  startTime: string | null
  endTime: string | null
  location: string | null
  content: string | null
}
export type AnnouncementInput = Saved & { kind: "announcement"; title: string; startDate: string; endDate: string; content: string }
export type EntryInput = HolidayInput | EventInput | AnnouncementInput
export type CalendarRequest =
  | { action: "read"; month: string }
  | { action: "save"; month: string; entry: EntryInput }
  | { action: "delete"; month: string; id: number; revision: number }
  | { action: "importHolidays"; month: string; year: number }

/** An announcement that runs today, for the home page. */
export type ActiveAnnouncement = { id: number; title: string; startDate: string; endDate: string; content: string }
export type HomeAnnouncements = { today: string; announcements: ActiveAnnouncement[] }

const fields: readonly CalendarField[] = ["title", "startDate", "endDate", "startTime", "endTime", "location", "content"]
export const isCalendarField = (value: unknown): value is CalendarField => fields.includes(value as CalendarField)

export type MonthStats = { days: number; holidays: number; sundays: number; saturdays: number; off: number; hours: number }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const identifier = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined

const isoDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function validCalendarMonth(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value >= calendarFirstMonth && value <= calendarLastMonth
}

export function validCalendarDate(value: unknown): value is string {
  return isoDate(value) && value >= lunarRange.first && value <= lunarRange.last
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

/** Days off and hours of a month as the hospital counts them: holidays on a weekend still count as a day each. */
export function monthStats(month: string, holidayDates: string[]): MonthStats {
  const year = Number(month.slice(0, 4))
  const index = Number(month.slice(5, 7))
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate()
  let sundays = 0
  let saturdays = 0
  for (let day = 1; day <= days; day++) {
    const value = weekday(`${month}-${String(day).padStart(2, "0")}`)
    if (value === 0) sundays++
    if (value === 6) saturdays++
  }
  const holidays = new Set(holidayDates.filter((date) => date.startsWith(`${month}-`))).size
  const off = holidays + sundays + saturdays
  return { days, holidays, sundays, saturdays, off, hours: Math.max(days - off, 0) * hoursPerDay }
}

/** What 班表編輯 takes from the calendar: the month's days off, and each holiday's name by its date. */
export type RosterHolidays = {
  /** Undefined outside the calendar's years or when it cannot be read. */
  daysOff?: number
  titles: Record<string, string>
  /** Some of it could not be read, so days without a mark may be holidays. */
  failed: boolean
}

/**
 * The months to read for a roster month's holidays. One read gives the whole year; December and January also need the
 * year next to them, as a week shown there may cross into it.
 */
export function rosterHolidayMonths(month: string) {
  const index = month.slice(5)
  return [month, ...index === "12" ? [offsetMonth(month, 1)] : index === "01" ? [offsetMonth(month, -1)] : []]
    .filter(validCalendarMonth)
}

/** Puts what was read for rosterHolidayMonths together. */
export function rosterHolidays(month: string, results: CalendarResult[]): RosterHolidays {
  const read = results.filter((result) => "holidays" in result)
  const own = read.find((result) => result.month === month)
  return {
    daysOff: own && monthStats(month, own.holidays.map((holiday) => holiday.date)).off,
    titles: Object.fromEntries(read.flatMap((result) => result.holidays.map((holiday) => [holiday.date, holiday.title]))),
    failed: read.length < results.length,
  }
}

export function yearStats(year: number, holidayDates: string[]) {
  const months = Array.from({ length: 12 }, (_, index) => {
    const month = `${year}-${String(index + 1).padStart(2, "0")}`
    return { month, ...monthStats(month, holidayDates) }
  })
  const total = months.reduce<MonthStats>((sum, item) => ({
    days: sum.days + item.days, holidays: sum.holidays + item.holidays, sundays: sum.sundays + item.sundays,
    saturdays: sum.saturdays + item.saturdays, off: sum.off + item.off, hours: sum.hours + item.hours,
  }), { days: 0, holidays: 0, sundays: 0, saturdays: 0, off: 0, hours: 0 })
  return { months, total }
}

export type Season = "spring" | "summer" | "autumn" | "winter"

export function calendarSeason(month: string): Season {
  const index = Number(month.slice(5, 7))
  if (index >= 2 && index <= 4) return "spring"
  if (index >= 5 && index <= 7) return "summer"
  if (index >= 8 && index <= 10) return "autumn"
  return "winter"
}

const nextDate = (date: string) => {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + 1)
  return value.toISOString().slice(0, 10)
}

export type HolidayRun = { start: string; end: string; label: string; holidays: CalendarHoliday[] }

/** Holidays on consecutive days as one run, such as 小年夜至春節初三. */
export function holidayRuns(holidays: CalendarHoliday[]): HolidayRun[] {
  const runs: HolidayRun[] = []
  for (const holiday of [...holidays].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = runs.at(-1)
    if (last && nextDate(last.end) === holiday.date) {
      last.end = holiday.date
      last.holidays.push(holiday)
    } else {
      runs.push({ start: holiday.date, end: holiday.date, label: "", holidays: [holiday] })
    }
  }
  for (const run of runs) {
    run.label = run.holidays.length === 1 ? run.holidays[0].title : `${run.holidays[0].title}至${run.holidays.at(-1)?.title}`
  }
  return runs
}

/** Matches the database: surrounding white space, including the ideographic space, is dropped. */
export const trimText = (value: string) => value.trim()
const textLength = (value: string) => Array.from(trimText(value)).length

export const holidayMessages = {
  title: `請填寫節日名稱，最多 ${holidayTitleLimit} 字。`,
  date: "請選擇日期。",
  range: `日期須在 ${calendarFirstYear} 至 ${calendarLastYear} 年之間。`,
}

export function holidayFieldErrors(input: { title: string; startDate: string }) {
  const errors: Partial<Record<"title" | "startDate", string>> = {}
  const length = textLength(input.title)
  if (length < 1 || length > holidayTitleLimit) errors.title = holidayMessages.title
  if (!isoDate(input.startDate)) errors.startDate = holidayMessages.date
  else if (!validCalendarDate(input.startDate)) errors.startDate = holidayMessages.range
  return errors
}

export const entryMessages = {
  eventTitle: `請填寫活動名稱，最多 ${entryTitleLimit} 字。`,
  announcementTitle: `請填寫公告標題，最多 ${entryTitleLimit} 字。`,
  startDate: "請選擇開始日期。",
  endDate: "請選擇結束日期。",
  range: holidayMessages.range,
  order: "結束日期不能早於開始日期。",
  period: `期間最長 ${longestPeriodDays} 天。`,
  startTime: "請選擇開始時間。",
  endTime: "請選擇結束時間。",
  timeOrder: "結束時間須晚於開始時間。",
  location: `地點最多 ${locationLimit} 字。`,
  eventContent: `說明最多 ${contentLimit} 字。`,
  announcementContent: `請填寫公告內容，最多 ${contentLimit} 字。`,
}

const daysBetween = (start: string, end: string) => (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000

/** HH:MM with hours 00–23 and minutes on the 10-minute grid. */
export const validCalendarTime = (value: unknown): value is string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]0$/.test(value)

function periodErrors(startDate: string, endDate: string) {
  const errors: FieldErrors = {}
  if (!isoDate(startDate)) errors.startDate = entryMessages.startDate
  else if (!validCalendarDate(startDate)) errors.startDate = entryMessages.range
  if (!isoDate(endDate)) errors.endDate = entryMessages.endDate
  else if (!validCalendarDate(endDate)) errors.endDate = entryMessages.range
  else if (!errors.startDate && endDate < startDate) errors.endDate = entryMessages.order
  else if (!errors.startDate && daysBetween(startDate, endDate) >= longestPeriodDays) errors.endDate = entryMessages.period
  return errors
}

/** The event form's checks, the same as the database's; empty times count as unchosen unless the event is all day. */
export function eventFieldErrors(input: {
  title: string; startDate: string; endDate: string; allDay: boolean; startTime: string; endTime: string; location: string; content: string
}) {
  const errors: FieldErrors = {}
  const length = textLength(input.title)
  if (length < 1 || length > entryTitleLimit) errors.title = entryMessages.eventTitle
  Object.assign(errors, periodErrors(input.startDate, input.endDate))
  if (!input.allDay) {
    if (!validCalendarTime(input.startTime)) errors.startTime = entryMessages.startTime
    if (!validCalendarTime(input.endTime)) errors.endTime = entryMessages.endTime
    else if (!errors.startTime && !errors.startDate && input.startDate === input.endDate && input.endTime <= input.startTime) {
      errors.endTime = entryMessages.timeOrder
    }
  }
  if (textLength(input.location) > locationLimit) errors.location = entryMessages.location
  if (textLength(input.content) > contentLimit) errors.content = entryMessages.eventContent
  return errors
}

export function announcementFieldErrors(input: { title: string; startDate: string; endDate: string; content: string }) {
  const errors: FieldErrors = {}
  const length = textLength(input.title)
  if (length < 1 || length > entryTitleLimit) errors.title = entryMessages.announcementTitle
  Object.assign(errors, periodErrors(input.startDate, input.endDate))
  const content = textLength(input.content)
  if (content < 1 || content > contentLimit) errors.content = entryMessages.announcementContent
  return errors
}

const optionalText = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string"
const blankToNull = (value: string | null | undefined) => (value && trimText(value)) || null

function parseEntry(entry: Record<string, unknown>, saved: Saved): EntryInput | undefined {
  const { title, startDate, endDate, startTime, endTime, location, content } = entry
  if (entry.kind === "holiday") {
    if (typeof title !== "string" || typeof startDate !== "string") return
    if (Object.keys(holidayFieldErrors({ title, startDate })).length) return
    return { ...saved, kind: "holiday", title: trimText(title), startDate }
  }
  if (typeof title !== "string" || typeof startDate !== "string" || typeof endDate !== "string" || !optionalText(content)) return
  if (entry.kind === "event") {
    if (!optionalText(startTime) || !optionalText(endTime) || !optionalText(location)) return
    const allDay = startTime == null && endTime == null
    const errors = eventFieldErrors({ title, startDate, endDate, allDay, startTime: startTime ?? "", endTime: endTime ?? "",
      location: location ?? "", content: content ?? "" })
    if (Object.keys(errors).length) return
    return { ...saved, kind: "event", title: trimText(title), startDate, endDate, startTime: allDay ? null : startTime ?? null,
      endTime: allDay ? null : endTime ?? null, location: blankToNull(location), content: blankToNull(content) }
  }
  if (entry.kind === "announcement") {
    if (location != null || startTime != null || endTime != null) return
    if (Object.keys(announcementFieldErrors({ title, startDate, endDate, content: content ?? "" })).length) return
    return { ...saved, kind: "announcement", title: trimText(title), startDate, endDate, content: trimText(content ?? "") }
  }
}

export function parseCalendarRequest(value: unknown): CalendarRequest | undefined {
  if (!record(value) || !validCalendarMonth(value.month)) return
  const month = value.month
  if (value.action === "read") return { action: "read", month }
  if (value.action === "save") {
    const entry = value.entry
    if (!record(entry)) return
    const id = entry.id === null ? null : identifier(entry.id)
    const revision = entry.revision === null ? null : identifier(entry.revision)
    if (id === undefined || revision === undefined || (id === null) !== (revision === null)) return
    const parsed = parseEntry(entry, { id, revision })
    return parsed && { action: "save", month, entry: parsed }
  }
  if (value.action === "delete") {
    const id = identifier(value.id)
    const revision = identifier(value.revision)
    return id && revision ? { action: "delete", month, id, revision } : undefined
  }
  if (value.action === "importHolidays") {
    const year = value.year
    return typeof year === "number" && Number.isInteger(year) && year >= calendarFirstYear && year <= calendarLastYear
      ? { action: "importHolidays", month, year } : undefined
  }
}

const weekdayNames = ["日", "一", "二", "三", "四", "五", "六"]

/** The day the page opens on: the requested day when it is in the month, else today when it is, else the 1st. */
export function initialCalendarDate(month: string, today: string, requested?: string) {
  if (requested?.startsWith(`${month}-`)) return requested
  return today.startsWith(`${month}-`) ? today : `${month}-01`
}

/** 2 月 4 日（四） */
export function calendarDateLabel(date: string) {
  return `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日（${weekdayNames[weekday(date)]}）`
}

/** What a screen reader hears for a day: 2 月 4 日 星期四，農曆十二月廿八，立春，節日小年夜，1 項活動 */
export function calendarDayLabel(date: string, day: { holiday?: string; events: number; announcements: number }) {
  return [
    `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日 星期${weekdayNames[weekday(date)]}`,
    lunarLabel(date), solarTerm(date),
    day.holiday && `節日${day.holiday}`,
    day.events > 0 && `${day.events} 項活動`,
    day.announcements > 0 && `${day.announcements} 則公告`,
  ].filter(Boolean).join("，")
}

export type HolidayTheme = "lantern" | "boat" | "moon" | "willow" | "pinwheel" | "book" | "fireworks" | "general"

const themes: [RegExp, HolidayTheme][] = [
  [/小年夜|除夕|春節/, "lantern"], [/端午/, "boat"], [/中秋/, "moon"], [/清明/, "willow"], [/兒童/, "pinwheel"],
  [/教師/, "book"], [/國慶|開國/, "fireworks"],
]

export function holidayTheme(title: string): HolidayTheme {
  return themes.find(([pattern]) => pattern.test(title))?.[1] ?? "general"
}

const shortDate = (date: string, year: boolean) =>
  `${year ? `${date.slice(0, 4)}/` : ""}${Number(date.slice(5, 7))}/${Number(date.slice(8))}`

/** 2/28, 2/4–2/8, or with years when the range crosses into another year. */
export function dateRangeLabel(start: string, end: string) {
  const years = start.slice(0, 4) !== end.slice(0, 4)
  return start === end ? shortDate(start, false) : `${shortDate(start, years)}–${shortDate(end, years)}`
}

export function entriesOn(entries: CalendarEntry[], date: string) {
  return entries.filter((entry) => entry.startDate <= date && entry.endDate >= date)
}

/** A day gets a dot for each day an event runs, and only on the first day of an announcement, which may run for weeks. */
export function dayHasMark(entries: CalendarEntry[], date: string) {
  return entries.some((entry) => entry.kind === "event" ? entry.startDate <= date && entry.endDate >= date : entry.startDate === date)
}

export type AgendaItem = {
  key: string
  kind: CalendarKind
  start: string
  end: string
  label: string
  entry?: CalendarEntry
}

/** The month's holidays, events and announcements by date; consecutive holidays are one item. */
export function monthAgenda(overview: CalendarOverview): AgendaItem[] {
  const first = `${overview.month}-01`
  const last = `${overview.month}-31`
  const holidays = holidayRuns(overview.holidays)
    .filter((run) => run.start <= last && run.end >= first)
    .map((run) => ({ key: `holiday-${run.start}`, kind: "holiday" as const, start: run.start, end: run.end, label: run.label }))
  const entries = overview.entries.map((entry) => ({
    key: `entry-${entry.id}`, kind: entry.kind, start: entry.startDate, end: entry.endDate, label: entry.title, entry,
  }))
  const order: Record<CalendarKind, number> = { announcement: 0, holiday: 1, event: 2 }
  return [...holidays, ...entries].sort((a, b) => a.start.localeCompare(b.start) || order[a.kind] - order[b.kind])
}
