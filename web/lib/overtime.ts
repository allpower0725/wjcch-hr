import { clock, dayLabel, dayPunches, type MyAttendance, type MyAttendanceResult, type Tone } from "./attendance"
import { taipeiStamp } from "./leave-request"
import { trimCorrectionReason, type CorrectionCase, type CorrectionFailure, type CorrectionRoute, type CorrectionStatus } from "./punch-correction"
import { approvalCaseId } from "./roster-approval"
import { offsetDate, offsetMonth } from "./roster-calendar"
import { validRosterDate } from "./roster-draft"

/** What the overtime is exchanged for: hours off, or pay. */
export type Compensation = "comp_leave" | "pay"
export type OvertimeStatus = CorrectionStatus
export type OvertimeFailure = CorrectionFailure
export type OvertimeRoute = CorrectionRoute

export const compensationLabels: Record<Compensation, string> = { comp_leave: "補休", pay: "加班費" }

/** upcoming: before the end; pending: until 30 minutes after it, or until the devices report; no_account: nothing to match. */
export type OvertimeState = "upcoming" | "pending" | "counted" | "missing" | "no_account"
export const overtimeStateLabels: Record<OvertimeState, string> = {
  upcoming: "待加班", pending: "比對中", counted: "已認列", missing: "缺卡", no_account: "無法認列",
}

/**
 * What approved overtime comes to. inAt and outAt are set for the ends that need a punch of their own; apply lists those a
 * 補打卡 can still be asked for, and pending the case being approved for one. earlyMinutes and lateMinutes are the time
 * punched beyond what was approved.
 */
export type OvertimeResult = {
  state: OvertimeState
  minutes: number
  inAt: string | null
  inCorrected: boolean
  outAt: string | null
  outCorrected: boolean
  earlyMinutes: number
  lateMinutes: number
  apply: ("in" | "out")[]
  pending: { in?: string; out?: string }
}

/** The work of the day and the overtime of its month, with the overtime asked for. */
export type OvertimeUsage = {
  shiftMinutes: number
  dayMinutes: number
  monthMinutes: number
  dayLimit: number
  monthLimit: number
  overDay: boolean
  overMonth: boolean
}

/** The roster of a day overtime can be asked for. */
export type OvertimeShift = { kind: "work" | "off"; name: string | null; segments: { start: string; end: string }[] | null }
/** punches: the times punched that day, in order; left out where they are not known. */
export type OvertimeDay = OvertimeShift & { date: string; punches?: string[] }

/** One of the employee's requests in the month, newest first; an approved one has its result. */
export type OvertimeApplication = {
  caseId: string
  workDate: string
  startsAt: string
  endsAt: string
  minutes: number
  compensation: Compensation
  status: OvertimeStatus
  assignee: string | null
  late: boolean
  submittedAt: string
  blockReason: string | null
  result: OvertimeResult | null
}

export type OvertimeMonth = {
  month: string
  today: string
  firstMonth: string
  lastMonth: string
  hasAccount: boolean
  exempt: boolean
  summary: { countedMinutes: number; compMinutes: number; payMinutes: number; limitMinutes: number; monthLimit: number }
  days: OvertimeDay[]
  applications: OvertimeApplication[]
}

/** What a time asked for comes to; problem says why it cannot be sent. workDate: the day it counts towards. */
export type OvertimeQuote = {
  workDate: string | null
  minutes: number
  late: boolean
  usage: OvertimeUsage | null
  problem: string | null
}

export type OvertimeRequestBody = {
  workDate: string
  shift: OvertimeShift | null
  startsAt: string
  endsAt: string
  minutes: number
  compensation: Compensation
  reason: string
  late: boolean
  usage: OvertimeUsage | null
  monthScheduledMinutes: number
  punches: { at: string }[]
  /** Once the overtime is over: what it comes to, as if approved while it is still being approved. */
  result: OvertimeResult | null
}

/** One request as the viewer may see it, from the applicant or from someone on its route. */
export type OvertimeCase = Omit<CorrectionCase, "type" | "correction"> & { type: "overtime"; overtime: OvertimeRequestBody }

/** A request as a card in 主管簽核. */
export type OvertimeCard = {
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  workDate: string
  startsAt: string
  endsAt: string
  minutes: number
  compensation: Compensation
  late: boolean
  overDay: boolean
  overMonth: boolean
  submittedAt: string
  closedAt: string | null
  status: OvertimeStatus
  blockReason: string | null
}

/** Times are Taipei YYYY-MM-DDTHH:MM on the 5 minutes. */
export type OvertimePost =
  | { action: "overtimeQuote"; startsAt: string; endsAt: string; previousCaseId?: string }
  | { action: "overtimeSubmit"; startsAt: string; endsAt: string; compensation: Compensation; reason: string; previousCaseId?: string }
  | { action: "overtimeWithdraw"; caseId: string }

export type OvertimeRequest = OvertimePost
  | { action: "overtimes"; month: string }
  | { action: "overtimeRoute" }
  | { action: "overtimeCase"; caseId: string }

export const overtimeReasonLimit = 200

const minuteOf = (value: string) => Math.floor(Date.parse(value) / 60_000)
/** The minutes from one time to another as the clock shows them, without the seconds. */
export const minutesBetween = (from: string, to: string) => minuteOf(to) - minuteOf(from)

/** 1 小時 47 分, 2 小時, 45 分 */
export function formatMinutes(minutes: number) {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return [hours > 0 && `${hours} 小時`, (rest > 0 || hours === 0) && `${rest} 分`].filter(Boolean).join(" ")
}

/** The times of a day (HH:MM) as the API takes them; an end at or before the start is on the next day. */
export function overtimeEnd(date: string, start: string, end: string) {
  const nextDay = end <= start
  return { startsAt: `${date}T${start}`, endsAt: `${nextDay ? offsetDate(date, 1) : date}T${end}`, nextDay }
}

/** The calendar day overtime starts on. */
export const overtimeDate = (startsAt: string) => taipeiStamp(startsAt).slice(0, 10)

/** 17:00–19:00, or 22:00–次日 02:00 */
export function overtimeTimes(startsAt: string, endsAt: string) {
  const date = overtimeDate(startsAt)
  return `${clock(startsAt, date)}–${clock(endsAt, date)}`
}

/** 12 月 22 日（二）17:00–19:00 */
export const overtimePeriod = (startsAt: string, endsAt: string) => dayLabel(overtimeDate(startsAt)) + overtimeTimes(startsAt, endsAt)

/** 當日工時將達 13 小時 30 分，超過 12 小時: a line for each limit that is passed. */
export function usageWarnings({ dayMinutes, monthMinutes, dayLimit, monthLimit, overDay, overMonth }: OvertimeUsage) {
  return [
    ...(overDay ? [`當日工時將達 ${formatMinutes(dayMinutes)}，超過 ${formatMinutes(dayLimit)}`] : []),
    ...(overMonth ? [`本月加班將達 ${formatMinutes(monthMinutes)}，超過 ${formatMinutes(monthLimit)}`] : []),
  ]
}

const recount = "補打卡核准後重新認列"
const noAccount = "未設定打卡帳號，無法認列"

/** 缺下班卡: the ends without a punch, whether a 補打卡 is being approved for them or not. */
function missingPunches({ inAt, outAt, apply, pending }: OvertimeResult) {
  const lacks = (end: "in" | "out") => (end === "in" ? inAt : outAt) === null && (apply.includes(end) || pending[end] !== undefined)
  return `缺${lacks("in") ? "上" : ""}${lacks("out") ? "下" : ""}班卡`
}

const punched = (side: "上班" | "下班", corrected: boolean) => side + (corrected ? "補打卡" : "打卡")

/** Approved overtime as a badge with notes on its punches: 已認列 1 小時 47 分 with 下班打卡 18:47. */
export function resultText(result: OvertimeResult, startsAt: string, endsAt: string): { label: string; tone: Tone; notes: string[] } {
  const { state, minutes, inAt, outAt, inCorrected, outCorrected, earlyMinutes, lateMinutes, pending } = result
  const date = overtimeDate(startsAt)
  const label = overtimeStateLabels[state]
  const punches = [
    ...(inAt ? [`${punched("上班", inCorrected)} ${clock(inAt, date)}`] : []),
    ...(outAt ? [`${punched("下班", outCorrected)} ${clock(outAt, date)}`] : []),
  ]
  const asked = pending.in !== undefined || pending.out !== undefined ? ["補打卡簽核中"] : []
  switch (state) {
    case "upcoming": return { label, tone: "neutral", notes: [] }
    case "pending": return { label, tone: "notice", notes: ["加班結束 30 分鐘且打卡資料同步後認列"] }
    case "no_account": return { label, tone: "notice", notes: [noAccount] }
    case "missing": return { label: missingPunches(result), tone: "issue",
      notes: asked.length ? [...punches, ...asked] : [[...punches, recount].join("，")] }
    case "counted": {
      const beyond = [
        ...(inAt && earlyMinutes ? [`${clock(inAt, date)} 開始打卡，超出核准時段 ${earlyMinutes} 分鐘`] : []),
        ...(outAt && lateMinutes ? [`打卡到 ${clock(outAt, date)}，超出核准時段 ${lateMinutes} 分鐘`] : []),
      ]
      return { label: `${label} ${formatMinutes(minutes)}`, tone: minutes ? "ok" : "neutral",
        notes: [...(beyond.length ? beyond : punches), ...asked] }
    }
  }
}

/** Why what counts differs from what was asked for, for the details of a case. */
export function resultGaps(result: OvertimeResult, startsAt: string, endsAt: string): string[] {
  const { state, inAt, outAt, inCorrected, outCorrected, earlyMinutes, lateMinutes } = result
  const date = overtimeDate(startsAt)
  if (state === "missing") return [`${missingPunches(result)}，${recount}`]
  if (state !== "counted") return resultText(result, startsAt, endsAt).notes
  const more = "超出的時間需另提申請"
  return [
    ...(inAt && minutesBetween(startsAt, inAt) > 0
      ? [`${punched("上班", inCorrected)} ${clock(inAt, date)}，晚於申請的開始時間 ${minutesBetween(startsAt, inAt)} 分鐘`] : []),
    ...(inAt && earlyMinutes ? [`${clock(inAt, date)} 開始打卡，超出申請時段 ${earlyMinutes} 分鐘，${more}`] : []),
    ...(outAt && minutesBetween(outAt, endsAt) > 0
      ? [`${punched("下班", outCorrected)} ${clock(outAt, date)}，早於申請的結束時間 ${minutesBetween(outAt, endsAt)} 分鐘`] : []),
    ...(outAt && lateMinutes ? [`打卡到 ${clock(outAt, date)}，超出申請時段 ${lateMinutes} 分鐘，${more}`] : []),
  ]
}

/**
 * The start the form opens with on a day: when a shift ends on it, the day's own or one that began the day before. Empty
 * when none does, or when it ends off the 5 minutes. A day overtimeDates adds follows a shift ending at midnight from 00:00.
 */
export function defaultOvertimeStart(days: OvertimeDay[], date: string) {
  for (const on of [date, offsetDate(date, -1)]) {
    const end = days.find((day) => day.date === on && day.kind === "work")?.segments?.at(-1)?.end
    if (!end || overtimeDate(end) !== date) continue
    const time = clock(end, date)
    // A shift ending at midnight ends the day before, not at the start of this one.
    if (time === "00:00" && days.some((day) => day.date === date)) continue
    if (Number(time.slice(3)) % 5 === 0) return time
  }
  return ""
}

const step = 5 * 60_000
const taipeiTime = (at: number) => taipeiStamp(new Date(at).toISOString()).slice(11, 16)
/** A punch to the minute, as its seconds do not count. */
const punchMinute = (at: string) => Math.floor(Date.parse(at) / 60_000) * 60_000
/** The 5 minutes a punch in starts and a punch out completes: 18:45 to 18:49 both give 18:45. */
const stepIn = (at: string) => Math.ceil(punchMinute(at) / step) * step
const stepOut = (at: string) => Math.floor(punchMinute(at) / step) * step

/**
 * The times the form opens with on a day: from the end of its shift to the last punch after it, or on a day off from its
 * first punch to its last, in full 5 minutes between the punches; or when that is longer, the overtime before a shift, from
 * its first punch to its start. An end is empty when no punch gives it.
 */
export function defaultOvertimeTimes(days: OvertimeDay[], date: string): Pick<OvertimeForm, "start" | "end"> {
  const own = days.find((day) => day.date === date)
  if (own?.kind === "off" && own.punches && own.punches.length > 1) {
    const [first, last] = [stepIn(own.punches[0]), stepOut(own.punches.at(-1)!)]
    if (last > first) return { start: taipeiTime(first), end: taipeiTime(last) }
  }
  const after = overtimeAfter(days, date)
  const before = overtimeBefore(days, date)
  const { startsAt, endsAt } = overtimeEnd(date, after.start || "00:00", after.end || after.start || "00:00")
  const length = after.end ? Date.parse(endsAt) - Date.parse(startsAt) : 0
  return before?.whole && before.to - before.from > length ? { start: taipeiTime(before.from), end: taipeiTime(before.to) } : after
}

/** From the end of the shift that ends on the day to the last punch after it. */
function overtimeAfter(days: OvertimeDay[], date: string): Pick<OvertimeForm, "start" | "end"> {
  const start = defaultOvertimeStart(days, date)
  if (!start) return { start, end: "" }
  const from = Date.parse(`${date}T${start}:00+08:00`)
  // The shift that ends then is the day's own or the one before, which keeps the punches after it.
  const on = [date, offsetDate(date, -1)].find((value) => {
    const end = days.find((day) => day.date === value && day.kind === "work")?.segments?.at(-1)?.end
    return end !== undefined && Date.parse(end) === from
  })
  const last = on && days.find((day) => day.date === on)?.punches?.at(-1)
  const to = last ? stepOut(last) : from
  return { start, end: to > from && to - from < 24 * 60 * 60_000 ? taipeiTime(to) : "" }
}

/** Coming in this long before a shift may be overtime; many come in up to half an hour early without any. */
const earliness = 30 * 60_000
/** The full 5 minutes from which overtime before a shift can count, when its first punch is 30 minutes or more before it. */
export function cameEarly(start: string | undefined, first: string | undefined) {
  return start !== undefined && first !== undefined && Date.parse(start) - punchMinute(first) >= earliness
    ? new Date(stepIn(first)).toISOString() : undefined
}

/**
 * The overtime before a shift that began on the day: the day's own shift, or the next day's when it was punched before
 * midnight. whole: nothing was punched in between but coming in for the shift
 * itself, so it ran to the start of the shift.
 */
function overtimeBefore(days: OvertimeDay[], date: string) {
  for (const on of [date, offsetDate(date, 1)]) {
    const day = days.find((item) => item.date === on && item.kind === "work")
    const start = day?.segments?.[0]?.start
    const punches = day?.punches ?? []
    const from = cameEarly(start, punches[0])
    if (!start || !from || overtimeDate(from) !== date) continue
    const to = Date.parse(start)
    const again = punches.some((at) => punchMinute(at) >= punchMinute(punches[0]) + step && punchMinute(at) <= to - earliness)
    return { on, from: Date.parse(from), to, first: punches[0], whole: !again && to % step === 0 }
  }
}

/**
 * The days up to today with the punches of the attendance months read, an approved 補打卡 among them; without them for staff
 * who do not punch.
 */
export function withPunches(days: OvertimeDay[], months: (Pick<MyAttendance, "month" | "hasAccount" | "exempt" | "days"> | Exclude<MyAttendanceResult, MyAttendance>)[],
  today: string): OvertimeDay[] {
  return days.map((day) => {
    const read = months.find((month) => "days" in month && month.month === day.date.slice(0, 7))
    if (!read || !("days" in read) || read.exempt || !read.hasAccount || day.date > today) return day
    const found = read.days.find((item) => item.date === day.date)
    return { ...day, punches: found ? dayPunches(found) : [] }
  })
}

/** 次日班打卡 22:28, for overtime before a shift that starts after midnight. */
function nextShiftNote(days: OvertimeDay[], date: string) {
  const before = overtimeBefore(days, date)
  return before && before.on !== date ? `次日班打卡 ${clock(before.first, date)}` : undefined
}

/** 打卡 07:55–18:47; nothing on a day off without punches. Today is not over, so what is missing is not mentioned. */
function punchNote({ date, kind, punches }: OvertimeDay, today: string) {
  if (!punches) return
  const [first, last] = [punches[0], punches.at(-1)].map((at) => at && clock(at, date))
  if (!first) return kind === "work" && date < today ? "沒有打卡" : undefined
  return first === last ? `${date < today ? "僅打卡" : "打卡"} ${first}` : `打卡 ${first}–${last}`
}

export const leftOnTimeText = "提早上班未滿 30 分鐘、下班後未滿 5 分鐘，沒有可申請的加班。"
/** The last punch is less than 5 minutes from the end of the shift, so no overtime followed it. */
export const leftOnTime = (end: string | undefined, last: string | undefined) =>
  end !== undefined && last !== undefined && Math.abs(punchMinute(last) - Date.parse(end)) < step

/** A past day whose shift, or the one before it on a day without a roster, was left on time, without overtime before one. */
function withoutOvertime(date: string, { today, days }: Pick<OvertimeMonth, "today" | "days">) {
  const shift = [date, offsetDate(date, -1)].map((on) => days.find((day) => day.date === on)).find(Boolean)
  return date < today && shift?.kind === "work" && leftOnTime(shift.segments?.at(-1)?.end, shift.punches?.at(-1))
    && !overtimeBefore(days, date)
}

/** The first day overtime can be asked for afterwards: 7 days before today. */
export const overtimeWindow = (today: string) => offsetDate(today, -7)

/** The last day overtime can be asked for: the end of next month. */
export const overtimeLast = (today: string) => offsetDate(`${offsetMonth(today.slice(0, 7), 2)}-01`, -1)
export const overtimeLastText = "只能申請到下個月底的加班。"

/**
 * The days the form offers: those with an effective roster, and the day after a shift less than 3 hours from midnight when
 * the roster stops there, since overtime that follows the shift past midnight counts for the shift's day. The database
 * refuses what does not follow it.
 */
export function overtimeDates({ today, exempt, days }: Pick<OvertimeMonth, "today" | "exempt" | "days">) {
  const listed = new Set(days.map((day) => day.date))
  return days.flatMap((day) => {
    const next = offsetDate(day.date, 1)
    const end = day.kind === "work" ? day.segments?.at(-1)?.end : undefined
    const follows = end !== undefined && minutesBetween(end, `${next}T00:00:00+08:00`) < 180
    return follows && !listed.has(next) && (!exempt || next <= today) ? [day.date, next] : [day.date]
  })
}

/**
 * The days the form offers, those before today apart from the rest, each with its shift and its punches so far. A past day
 * whose shift was left on time is not listed, unless overtime before a shift began on it.
 */
export function overtimeDateGroups(month: Pick<OvertimeMonth, "today" | "exempt" | "days">) {
  const { today, days } = month
  const items = overtimeDates(month).filter((value) => !withoutOvertime(value, month)).map((value) => {
    const day = days.find((item) => item.date === value)
    return { value, label: `${dayLabel(value)}${value === today ? "今天" : ""}`, detail: day ? shiftSpan(day) : "接前一天的班",
      note: [day && punchNote(day, today), nextShiftNote(days, value)].filter(Boolean).join("、") || undefined }
  })
  return [
    { label: "補申請（近 7 天）", items: items.filter(({ value }) => value < today) },
    { label: "今天與之後", items: items.filter(({ value }) => value >= today) },
  ].filter((group) => group.items.length)
}

/** A 08:00–16:30, from the start of the first part to the end of the last, or 休假 */
function shiftSpan({ date, kind, name, segments }: OvertimeDay) {
  const [first, last] = [segments?.[0], segments?.at(-1)]
  return [name ?? (kind === "off" ? "休假" : "班次"), first && last && `${clock(first.start, date)}–${clock(last.end, date)}`].filter(Boolean).join(" ")
}

/** What the month's counted overtime is exchanged for: one kind by name, both with their hours, nothing without any. */
export function compensationSplit({ compMinutes, payMinutes }: Pick<OvertimeMonth["summary"], "compMinutes" | "payMinutes">) {
  const parts = ([["comp_leave", compMinutes], ["pay", payMinutes]] as const).filter(([, minutes]) => minutes > 0)
  return parts.map(([kind, minutes]) => parts.length > 1 ? `${compensationLabels[kind]} ${formatMinutes(minutes)}` : compensationLabels[kind]).join("、")
}

/** Why overtime cannot be asked for on a day, or undefined when it is one of the days listed. */
export function overtimeDateProblem(date: string, { today, exempt, days }: Pick<OvertimeMonth, "today" | "exempt" | "days">) {
  if (overtimeDates({ today, exempt, days }).includes(date)) return withoutOvertime(date, { today, days }) ? leftOnTimeText : undefined
  if (date < overtimeWindow(today)) return "只能補申請 7 天內的加班。"
  if (exempt && date > today) return "免打卡人員請在加班結束後申請。"
  if (date > overtimeLast(today)) return overtimeLastText
  return "這天沒有已生效的班表，不能申請加班。"
}

/** 日班 A 08:00–12:00、13:00–17:00, or 休假 */
export function overtimeShiftLabel({ date, kind, name, segments }: OvertimeDay) {
  const times = (segments ?? []).map((segment) => `${clock(segment.start, date)}–${clock(segment.end, date)}`).join("、")
  return [name ?? (kind === "off" ? "休假" : "班次"), times].filter(Boolean).join(" ")
}

/** The form: a time is HH:MM, HH: while only its hour is chosen, or empty. */
export type OvertimeForm = {
  date: string | null
  start: string
  end: string
  compensation: Compensation | null
  reason: string
}
export type OvertimeProblems = Partial<Record<keyof OvertimeForm, string>>

/** The form of a new request: 補休 unless 加班費 is chosen, with the times defaultOvertimeTimes gives for the day. */
export const newOvertimeForm = (days: OvertimeDay[], date?: string): OvertimeForm => ({
  date: date ?? null, ...(date ? defaultOvertimeTimes(days, date) : { start: "", end: "" }), compensation: "comp_leave", reason: "",
})

const timeOfDay = /^(?:[01][0-9]|2[0-3]):[0-5][05]$/
export const isOvertimeTime = (value: string) => timeOfDay.test(value)

/** What is missing from the form as filled so far; the database checks the times and the limits. */
export function overtimeProblems(form: OvertimeForm): OvertimeProblems {
  const problems: OvertimeProblems = {}
  if (!form.date) problems.date = "請選擇加班日期。"
  if (!isOvertimeTime(form.start)) problems.start = "請選擇開始時間。"
  if (!isOvertimeTime(form.end)) problems.end = "請選擇結束時間。"
  if (!form.compensation) problems.compensation = "請選擇補休或加班費。"
  const reason = trimCorrectionReason(form.reason)
  if (!reason) problems.reason = "請填寫加班原因。"
  else if (Array.from(reason).length > overtimeReasonLimit) problems.reason = `加班原因最多 ${overtimeReasonLimit} 字。`
  return problems
}

const allowed = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key))
const overtimeStamp = (value: unknown): value is string =>
  typeof value === "string" && value[10] === "T" && validRosterDate(value.slice(0, 10)) && isOvertimeTime(value.slice(11))

/** A request from the 加班申請 page, or null when it is not one the API sends on. */
export function parseOvertimePost(value: unknown): OvertimePost | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.action === "overtimeWithdraw") {
    return allowed(body, ["action", "caseId"]) && approvalCaseId(body.caseId) ? { action: "overtimeWithdraw", caseId: body.caseId } : null
  }
  const { startsAt, endsAt, compensation, reason, previousCaseId } = body
  if (!overtimeStamp(startsAt) || !overtimeStamp(endsAt)) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const previous = previousCaseId === undefined ? {} : { previousCaseId }
  if (body.action === "overtimeQuote") {
    return allowed(body, ["action", "startsAt", "endsAt", "previousCaseId"]) ? { action: "overtimeQuote", startsAt, endsAt, ...previous } : null
  }
  if (body.action !== "overtimeSubmit"
    || !allowed(body, ["action", "startsAt", "endsAt", "compensation", "reason", "previousCaseId"])) return null
  if ((compensation !== "comp_leave" && compensation !== "pay") || typeof reason !== "string") return null
  const trimmed = trimCorrectionReason(reason)
  if (!trimmed || Array.from(trimmed).length > overtimeReasonLimit) return null
  return { action: "overtimeSubmit", startsAt, endsAt, compensation, reason: trimmed, ...previous }
}
