import { clock, dayLabel, type Tone } from "./attendance"
import { parseWithdraw, type CorrectionCase, type CorrectionFailure, type CorrectionRoute, type CorrectionStatus, type Returned } from "./punch-correction"
import { approvalCaseId } from "./roster-approval"
import { offsetDate } from "./roster-calendar"
import { validRosterDate } from "./roster-draft"
import type { LeaveDay } from "./leave-times"
import { declineTextLimit, type DayLabel, type MonthHours, type RosterChange, type SwapConfirmation, type SwapPerson } from "./shift-swap"

/** The leave types in the order the form lists them, the more often used first. */
export const leaveTypes = [
  { key: "annual", label: "特休" },
  { key: "compensatory", label: "補休" },
  { key: "sick", label: "病假" },
  { key: "personal", label: "事假" },
  { key: "official", label: "公假" },
  { key: "funeral", label: "喪假" },
  { key: "marriage", label: "婚假" },
  { key: "prenatal", label: "產檢假" },
  { key: "injury", label: "公傷假" },
  { key: "maternity", label: "產假" },
  { key: "parental", label: "育嬰假" },
] as const

export type LeaveType = (typeof leaveTypes)[number]["key"]
/** A leave given back whole by 銷假 is cancelled; nothing else can be. */
export type LeaveStatus = CorrectionStatus | "cancelled"
export type LeaveFailure = CorrectionFailure
export type LeaveRoute = CorrectionRoute

export const leaveTypeLabels = Object.fromEntries(leaveTypes.map((item) => [item.key, item.label])) as Record<LeaveType, string>

/** 特休 and 補休 are balances of hours, so 長假, which goes by days, does not offer them. */
export const countedLeave = (type: LeaveType | null) => type === "annual" || type === "compensatory"

export const isLeaveType = (value: unknown): value is LeaveType => leaveTypes.some((item) => item.key === value)

export const leaveStatusLabels: Record<LeaveStatus, string> = {
  submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回",
  dropped: "已取消", cancelled: "已銷假",
}

export const leaveStatusTones: Record<LeaveStatus, Tone> = {
  submitted: "notice", approved: "ok", returned: "issue", rejected: "issue", withdrawn: "neutral",
  dropped: "neutral", cancelled: "neutral",
}

export const leaveTextLimit = 200

/** 特休 as the database counts it; without an opening balance there is none, and 特休 cannot be requested. */
export type AnnualLeaveBalance = {
  set: boolean
  openingMinutes: number | null
  setAt: string | null
  balanceMinutes: number | null
  /** Asked for in 請假 and still being approved. */
  pendingMinutes: number
  /** Planned as 特休假 in rosters not in force yet. */
  plannedMinutes: number
  availableMinutes: number | null
  nextGrant: { date: string; minutes: number } | null
  hireDate: string | null
}

/**
 * 補休 as the database counts it: the opening balance and the hours approved overtime earned, less what was taken.
 * Without an opening balance it starts at 0. Hours past their expiry are told but can still be used.
 */
export type CompLeaveBalance = {
  set: boolean
  openingMinutes: number
  /** The opening balance is a made-up value for trying the system out. */
  isTest: boolean
  setAt: string | null
  earnedMinutes: number
  balanceMinutes: number
  pendingMinutes: number
  /** Planned as 補休假 in rosters not in force yet. */
  plannedMinutes: number
  availableMinutes: number
  nextExpiry: { date: string; minutes: number } | null
  expiredMinutes: number
}

/** One effective work shift a leave meets, with the minutes it takes from that shift's work segments. */
export type LeaveShift = {
  date: string
  code?: string
  name?: string
  start: string
  end: string
  minutes: number
  whole: boolean
  /** In a quote, for a shift from today on: the colleagues of the applicant's unit who could cover it on its own. */
  candidates?: SwapPerson[]
}

/** A shift of a leave, by its date, and the colleague asked to cover it. */
export type LeaveCover = { date: string; employeeId: number }

/** Whether the 代班人 chosen can cover their shifts: every change they make, and what stops a shift, by date. */
export type CoverQuote = { changes: RosterChange[]; problems: { date: string; problem: string }[] }

/** The hours a leave would take; with 代班人 asked for, whether they can cover their shifts. */
export type LeaveQuote = { minutes: number; shifts: LeaveShift[]; missingDates: string[]; late: boolean; substitutes?: CoverQuote | null
  /** For 長假: the days it covers, days off included, and how many of them have no effective roster yet. */
  days?: number; unrosteredDays?: number }

/**
 * How a leave was asked for: by shift, or by day as 長假, with the days it covers. 長假 runs from the first day's 00:00 to
 * the 00:00 after the last day.
 */
export type LeaveMode = { byDay: boolean; days: number | null }

type ApplicationBase = {
  caseId: string
  status: LeaveStatus
  /** Whoever the case waits for: every colleague who still has to agree (joined with 、), or the manager. */
  assignee: string | null
  submittedAt: string
  blockReason: string | null
  /** The case waits for the colleagues who have to agree. */
  confirming: boolean
  /** A colleague did not agree. */
  declined: boolean
}

/**
 * What a 銷假 gives back: the leave ran to beforeEndsAt and now ends at endsAt, or is given back whole without one. days
 * and minutes are what is given back, days for 長假.
 */
export type CancelPeriod = LeaveMode & { startsAt: string; endsAt: string | null; beforeEndsAt: string; minutes: number }

/** One of the employee's requests in the month, latest first: a leave starting in it, its 銷假, or a 調班 with a date in it. */
export type LeaveApplication =
  | ApplicationBase & LeaveMode & {
      kind: "leave"
      type: LeaveType
      startsAt: string
      endsAt: string
      minutes: number
      late: boolean
      /** The 代班人, each once, by the first shift they cover (joined with 、). */
      substitute: string | null
    }
  | ApplicationBase & CancelPeriod & {
      kind: "cancel"
      leaveCaseId: string
      type: LeaveType
      /** The 代班人 whose days are put back (joined with 、). */
      substitute: string | null
    }
  | ApplicationBase & { kind: "swap"; date: string; targetDate: string; target: string | null }

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** What names a request, wherever it is listed. */
export type LeaveSummary = Without<LeaveApplication, keyof ApplicationBase | "late" | "leaveCaseId">

/** The shift 打卡紀錄 asked to take leave from, or why that day cannot take leave. */
export type LeavePrefill = { date: string; start: string; end: string } | { date: string; problem: string }

export type MyLeaves = {
  month: string
  today: string
  firstMonth: string
  lastMonth: string
  annual: AnnualLeaveBalance
  comp: CompLeaveBalance
  monthMinutes: number
  applications: LeaveApplication[]
  /** The days from today to the end of next month the employee works, for the 調班 form. */
  workDays: { date: string; day: DayLabel }[]
  /** The work days a leave can start or end on, from the month (or seven days ago) to the last effective month. */
  leaveDays?: LeaveDay[]
  /** 調班, 代班 and 銷假 waiting for this employee to agree. */
  confirmations: SwapConfirmation[]
  prefill?: LeavePrefill
}

/** Whether a 代班人 agreed: they answer once for all the shifts they cover. */
export type CoverStatus = "waiting" | "confirmed" | "declined"

export const coverStatusLabels: Record<CoverStatus, string> = { waiting: "待確認", confirmed: "已同意", declined: "不同意" }
export const coverStatusTones: Record<CoverStatus, Tone> = { waiting: "notice", confirmed: "ok", declined: "issue" }

/** A shift a 代班人 covers, whether they agreed, and the change it makes to their roster. */
export type LeaveSubstitute = {
  date: string
  employeeId: number
  name: string
  unit: string | null
  status: CoverStatus
  change: RosterChange
}

/**
 * What was asked: the type, the time, the shifts it took hours from when it was sent and why, and the 代班人 of each
 * shift that has one. A 代班人 does not see the type, the reasons or the balances.
 */
export type LeaveRequestBody = LeaveMode & {
  type: LeaveType | null
  startsAt: string
  endsAt: string
  /** When the leave would have ended before 銷假 shortened it. */
  originalEndsAt: string | null
  minutes: number
  shifts: LeaveShift[]
  reason: string | null
  lateReason: string | null
  annual: (AnnualLeaveBalance & { afterMinutes: number | null }) | null
  comp: (CompLeaveBalance & { afterMinutes: number | null }) | null
  /** By date; empty without 代班人. */
  substitutes: LeaveSubstitute[]
}

/** A 銷假 of a leave, latest first, as the leave lists it. */
export type LeaveCancellation = { caseId: string; status: LeaveStatus; endsAt: string | null; beforeEndsAt: string; submittedAt: string }

/** One leave request as the viewer may see it, from the applicant or from someone on its route. */
export type LeaveCase = Omit<CorrectionCase, "type" | "correction" | "status"> & {
  type: "leave"
  status: LeaveStatus
  /** The applicant can ask for 銷假: it is approved, not all of it is more than seven days ago and no 銷假 is pending. */
  canCancel: boolean
  cancellations: LeaveCancellation[]
  leave: LeaveRequestBody
  /** Only for the managers on the route. */
  hours: MonthHours[] | null
}

/** A leave request as a card in 主管簽核. */
export type LeaveCard = LeaveMode & {
  kind: "leave"
  /** The 代班人, each once, by the first shift they cover (joined with 、). */
  substitute: string | null
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  type: LeaveType
  startsAt: string
  endsAt: string
  minutes: number
  late: boolean
  submittedAt: string
  closedAt: string | null
  status: LeaveStatus
  blockReason: string | null
}

/** Which approved leave to give back, and the last day (or the date of the last shift) that stays; all of it without one. */
export type CancelRequest = { cancelCaseId: string; lastDate?: string }

export type LeavePost =
  | { action: "leaveSubmit"; type: LeaveType; startsAt: string; endsAt: string; reason?: string; lateReason?: string;
      previousCaseId?: string; substitutes?: LeaveCover[] }
  | { action: "leaveSubmit"; type: LeaveType; byDay: true; firstDate: string; lastDate: string; reason?: string; lateReason?: string;
      previousCaseId?: string; substitutes?: LeaveCover[] }
  | ({ action: "leaveQuote"; previousCaseId?: string } & CancelRequest)
  | ({ action: "leaveSubmit"; reason?: string; previousCaseId?: string } & CancelRequest)
  | { action: "leaveWithdraw"; caseId: string } & Returned
  | { action: "leaveQuote"; startsAt: string; endsAt: string; substitutes?: LeaveCover[] }
  | { action: "leaveQuote"; byDay: true; firstDate: string; lastDate: string; substitutes?: LeaveCover[] }
  | { action: "swapPeople"; date: string }
  // Without targetId the shift moves to a day off of the applicant's own.
  | { action: "swapDates"; date: string; targetId?: number }
  | { action: "swapQuote"; date: string; targetId?: number; targetDate: string }
  | { action: "swapSubmit"; date: string; targetId?: number; targetDate: string; reason?: string; previousCaseId?: string }
  | { action: "swapConfirm"; caseId: string }
  | { action: "swapDecline"; caseId: string; reason: string }

/** The posts that only read, so the API asks for no write scope. */
export const leaveReads = new Set<LeavePost["action"]>(["leaveQuote", "swapPeople", "swapDates", "swapQuote"])

export type LeaveRequest = LeavePost
  // previousCaseId: the returned leave being sent again, whose days can be further back.
  | { action: "leaves"; month: string; date?: string; previousCaseId?: string }
  | { action: "leaveRoute" }
  | { action: "leaveCase"; caseId: string }

const taipeiOffset = 8 * 3_600_000
const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

/** 8 小時, 3.5 小時: minutes as hours. */
export function formatLeaveHours(minutes: number) {
  return `${Number((minutes / 60).toFixed(2))} 小時`
}

/** 34 小時 30 分, 8 小時, 35 分: 補休 is earned in steps of 5 minutes, so its hours are not told as fractions. */
export function formatLeaveDuration(minutes: number) {
  const total = Math.abs(minutes)
  const hours = Math.floor(total / 60)
  const rest = total % 60
  return (minutes < 0 ? "-" : "") + [(hours > 0 || rest === 0) && `${hours} 小時`, rest > 0 && `${rest} 分`].filter(Boolean).join(" ")
}

/** A Taipei date and time as YYYY-MM-DDTHH:MM on a real day. */
export const leaveStamp = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const date = stamp.exec(value)?.[1]
  return date !== undefined && validRosterDate(date)
}

/** A moment as the YYYY-MM-DDTHH:MM it shows in Taipei. */
export const taipeiStamp = (value: string) => new Date(Date.parse(value) + taipeiOffset).toISOString().slice(0, 16)

/** 12 月 14 日（一）08:00–12:00, or both days when the leave crosses midnight. */
export function leaveRangeLabel(startsAt: string, endsAt: string) {
  const start = taipeiStamp(startsAt)
  const end = taipeiStamp(endsAt)
  const [startDate, startTime] = start.split("T")
  const [endDate, endTime] = end.split("T")
  return startDate === endDate ? `${dayLabel(startDate)}${startTime}–${endTime}`
    : `${dayLabel(startDate)}${startTime} – ${dayLabel(endDate)}${endTime}`
}

type LeavePeriod = LeaveMode & { startsAt: string; endsAt: string }

/** The first and the last day of 長假 from the moments it is kept as. */
export const longLeaveDates = (leave: { startsAt: string; endsAt: string }) => ({
  first: taipeiStamp(leave.startsAt).slice(0, 10), last: offsetDate(taipeiStamp(leave.endsAt).slice(0, 10), -1),
})

/** 3 月 1 日（一） – 4 月 25 日（日）, with the years when they differ, or the one day. */
export function longLeaveRangeLabel(first: string, last: string) {
  if (first === last) return dayLabel(first)
  const year = (date: string) => first.slice(0, 4) === last.slice(0, 4) ? "" : `${date.slice(0, 4)} 年 `
  return `${year(first)}${dayLabel(first)} – ${year(last)}${dayLabel(last)}`
}

/** When a leave is: its days for 長假, otherwise its times. */
export function leavePeriodLabel(leave: LeavePeriod) {
  if (!leave.byDay) return leaveRangeLabel(leave.startsAt, leave.endsAt)
  const { first, last } = longLeaveDates(leave)
  return longLeaveRangeLabel(first, last)
}

/** How much a leave is: 56 天 for 長假, otherwise 8 小時. */
export const leaveAmountLabel = (leave: LeaveMode & { minutes: number }) =>
  leave.byDay ? `${leave.days} 天` : formatLeaveHours(leave.minutes)

/** 12 月 14 日（一）白班 08:00–17:00: a shift a leave meets, with its scheduled times. */
export function leaveShiftLabel(shift: LeaveShift) {
  return `${dayLabel(shift.date)}${shift.name ?? shift.code ?? "班次"} ${clock(shift.start, shift.date)}–${clock(shift.end, shift.date)}`
}

/** The 特休 set aside by 請假 being approved and by rosters, and the hours that can still be asked for. */
export function annualHint(annual: AnnualLeaveBalance) {
  if (!annual.set || annual.availableMinutes === null) return ""
  const aside = [annual.pendingMinutes > 0 && `簽核中 ${formatLeaveHours(annual.pendingMinutes)}`,
    annual.plannedMinutes > 0 && `預排 ${formatLeaveHours(annual.plannedMinutes)}`].filter(Boolean)
  return `特休${aside.length ? `${aside.join("、")}，` : ""}可再申請 ${formatLeaveHours(annual.availableMinutes)}`
}

/** Why 特休 cannot be asked for these minutes: no opening balance yet, or not enough left after what is being approved. */
export function annualProblem(annual: AnnualLeaveBalance, minutes: number) {
  if (!annual.set) return "尚未設定特休起始餘額，請洽人事。"
  if (minutes > (annual.availableMinutes ?? 0)) return "特休餘額不足。"
  return undefined
}

const compAside = (comp: CompLeaveBalance) => [comp.pendingMinutes > 0 && `簽核中 ${formatLeaveDuration(comp.pendingMinutes)}`,
  comp.plannedMinutes > 0 && `預排 ${formatLeaveDuration(comp.plannedMinutes)}`].filter(Boolean).join("、")

/** The 補休 set aside by 請假 being approved and by rosters, and the hours that can still be asked for. */
export function compHint(comp: CompLeaveBalance) {
  const aside = compAside(comp)
  return `補休${aside && `${aside}，`}可再申請 ${formatLeaveDuration(comp.availableMinutes)}`
}

/** Under the balance of 補休: what can still be asked for when some is set aside, and the hours that expire or have expired. */
export function compNotes(comp: CompLeaveBalance) {
  const aside = compAside(comp)
  return [
    aside && `補休可再申請 ${formatLeaveDuration(comp.availableMinutes)}，${aside}`,
    comp.nextExpiry && `補休最近到期：${comp.nextExpiry.date.split("-").map(Number).join("/")}，${formatLeaveDuration(comp.nextExpiry.minutes)}`,
    comp.expiredMinutes > 0 && `補休已到期未休：${formatLeaveDuration(comp.expiredMinutes)}，仍可使用`,
  ].filter((note): note is string => Boolean(note))
}

export const compProblem = (comp: CompLeaveBalance, minutes: number) =>
  minutes > comp.availableMinutes ? "補休餘額不足。" : undefined

const stampTime = (value: string) => Date.parse(`${value}:00+08:00`)

/** Leave whose start is already past is a late request and needs a reason. */
export function isLateLeave(startsAt: string, now: Date) {
  return stampTime(startsAt) < now.getTime()
}

/** The text as the database keeps it: spaces, tabs, line breaks and full-width spaces trimmed from both ends. */
export const trimLeaveText = (value: string) => value.replace(/^[ \t\r\n　]+|[ \t\r\n　]+$/g, "")

const length = (value: string) => Array.from(value).length

const addDays = (date: string, days: number) => new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10)

/** Why a leave cannot start that long ago: seven days back, or the day a returned one started when that is earlier. */
function tooEarly(date: string, today: string, since?: string) {
  const week = addDays(today, -7)
  if (since && since < week) return date < since ? "開始日最早只能選原本的開始日。" : undefined
  return date < week ? "只能補申請 7 天內的請假。" : undefined
}

export type LeaveForm = { type: string; startsAt: string; endsAt: string; reason: string; lateReason: string }
export type LeaveProblems = Partial<Record<keyof LeaveForm, string>>

/**
 * What is wrong with the leave form as filled so far, by field; the database checks everything again. Times sit on the
 * half hour unless they are in allowed, the start or end of a shift that is off the grid. since: the day a returned leave
 * being sent again started, which it can go back to.
 */
export function leaveProblems(form: LeaveForm, now: Date, today: string, allowed: string[] = [], since?: string): LeaveProblems {
  const problems: LeaveProblems = {}
  const onGrid = (value: string) => leaveStamp(value) && (["00", "30"].includes(value.slice(14)) || allowed.includes(value))
  if (!isLeaveType(form.type)) problems.type = "請選擇假別。"
  if (!form.startsAt) problems.startsAt = "請選擇開始時間。"
  else if (!onGrid(form.startsAt)) problems.startsAt = "請以半小時為單位選擇時間。"
  else if (tooEarly(form.startsAt.slice(0, 10), today, since)) problems.startsAt = tooEarly(form.startsAt.slice(0, 10), today, since)
  if (!form.endsAt) problems.endsAt = "請選擇結束時間。"
  else if (!onGrid(form.endsAt)) problems.endsAt = "請以半小時為單位選擇時間。"
  else if (leaveStamp(form.startsAt) && stampTime(form.endsAt) <= stampTime(form.startsAt)) problems.endsAt = "結束時間要晚於開始時間。"
  if (length(trimLeaveText(form.reason)) > leaveTextLimit) problems.reason = `請假說明最多 ${leaveTextLimit} 字。`
  if (leaveStamp(form.startsAt) && isLateLeave(form.startsAt, now)) {
    const late = trimLeaveText(form.lateReason)
    if (!late) problems.lateReason = "請填寫補申請原因。"
    else if (length(late) > leaveTextLimit) problems.lateReason = `補申請原因最多 ${leaveTextLimit} 字。`
  }
  return problems
}

export type LongLeaveForm = { type: string; firstDate: string; lastDate: string; reason: string; lateReason: string }

/** The longest one 長假 can be. */
export const longLeaveYears = 2

/** What is wrong with the form for 長假, under the same names as leaveProblems: startsAt is its first day, endsAt its last. */
export function longLeaveProblems(form: LongLeaveForm, today: string, since?: string): LeaveProblems {
  const problems: LeaveProblems = {}
  const { firstDate, lastDate } = form
  if (!isLeaveType(form.type) || countedLeave(form.type)) problems.type = "請選擇假別。"
  if (!validRosterDate(firstDate)) problems.startsAt = "請選擇開始日。"
  else if (tooEarly(firstDate, today, since)) problems.startsAt = tooEarly(firstDate, today, since)
  if (!validRosterDate(lastDate)) problems.endsAt = "請選擇結束日。"
  else if (validRosterDate(firstDate)) {
    if (lastDate < firstDate) problems.endsAt = "結束日不能早於開始日。"
    // The same day two years later is the first one too many; 2/29 has none, and 2/28 takes its place as in the database.
    else if (lastDate >= yearsLater(firstDate, longLeaveYears)) problems.endsAt = `長假一次最長 ${longLeaveYears} 年。`
  }
  if (length(trimLeaveText(form.reason)) > leaveTextLimit) problems.reason = `請假說明最多 ${leaveTextLimit} 字。`
  if (validRosterDate(firstDate) && firstDate < today) {
    const late = trimLeaveText(form.lateReason)
    if (!late) problems.lateReason = "請填寫補申請原因。"
    else if (length(late) > leaveTextLimit) problems.lateReason = `補申請原因最多 ${leaveTextLimit} 字。`
  }
  return problems
}

function yearsLater(date: string, years: number) {
  const year = Number(date.slice(0, 4)) + years
  const later: string = `${year}${date.slice(4)}`
  return validRosterDate(later) ? later : `${year}-02-28`
}

const allowedKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key))

/** Optional text trimmed, or undefined when empty; null when it is not text or too long. */
function optionalText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== "string") return null
  const trimmed = trimLeaveText(value)
  if (length(trimmed) > leaveTextLimit) return null
  return trimmed || undefined
}

/** An employee id the page sends: a positive whole number. */
const personId = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647

/** The most shifts a leave names 代班人 for: two months of daily shifts. */
const coverLimit = 62

/** The 代班人 a page sends: each shift's date once with a colleague, or null when the list is not that. */
function parseCovers(value: unknown): LeaveCover[] | null {
  if (!Array.isArray(value) || value.length > coverLimit) return null
  const covers: LeaveCover[] = []
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    if (!allowedKeys(entry, ["date", "employeeId"]) || !validRosterDate(entry.date) || !personId(entry.employeeId)) return null
    if (covers.some((cover) => cover.date === entry.date)) return null
    covers.push({ date: entry.date, employeeId: entry.employeeId })
  }
  return covers
}

/** The first and the last day of 長假 a page sends. */
function parseDays({ byDay, firstDate, lastDate }: Record<string, unknown>) {
  return byDay === true && validRosterDate(firstDate) && validRosterDate(lastDate) ? { byDay, firstDate, lastDate } as const : null
}

/** A 銷假 quoted or sent. */
function parseCancelPost(body: Record<string, unknown>): LeavePost | null {
  const { action, cancelCaseId, lastDate, previousCaseId } = body
  if (!approvalCaseId(cancelCaseId) || (lastDate !== undefined && !validRosterDate(lastDate))) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const target = { cancelCaseId, ...(lastDate !== undefined && { lastDate }), ...(previousCaseId !== undefined && { previousCaseId }) }
  if (action === "leaveQuote") return allowedKeys(body, ["action", "cancelCaseId", "lastDate", "previousCaseId"]) ? { action, ...target } : null
  if (action !== "leaveSubmit" || !allowedKeys(body, ["action", "cancelCaseId", "lastDate", "reason", "previousCaseId"])) return null
  const reason = optionalText(body.reason)
  return reason === null ? null : { action, ...target, ...(reason && { reason }) }
}

/**
 * Whether a post comes from a page older than 逐班代班人, which names one 代班人 for the whole leave or asks for
 * colleagues by purpose; the API asks it to reload instead of losing the 代班人.
 */
export function stalePost(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && ("substituteId" in value || "purpose" in value)
}

/** A request from the 請假/調班 page, or null when it is not one the API sends on. */
export function parseLeavePost(value: unknown): LeavePost | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if ("cancelCaseId" in body) return parseCancelPost(body)
  const substitutes = body.substitutes === undefined ? undefined : parseCovers(body.substitutes)
  if (substitutes === null) return null
  switch (body.action) {
    case "leaveWithdraw":
      return parseWithdraw("leaveWithdraw", body)
    case "swapConfirm":
      return allowedKeys(body, ["action", "caseId"]) && approvalCaseId(body.caseId) ? { action: "swapConfirm", caseId: body.caseId } : null
    case "swapDecline": {
      if (!allowedKeys(body, ["action", "caseId", "reason"]) || !approvalCaseId(body.caseId) || typeof body.reason !== "string") return null
      const reason = trimLeaveText(body.reason)
      return reason && length(reason) <= declineTextLimit ? { action: "swapDecline", caseId: body.caseId, reason } : null
    }
    case "leaveQuote":
      if (body.byDay !== undefined) {
        const days = allowedKeys(body, ["action", "byDay", "firstDate", "lastDate", "substitutes"]) && parseDays(body)
        return days ? { action: "leaveQuote", ...days, ...(substitutes && { substitutes }) } : null
      }
      return allowedKeys(body, ["action", "startsAt", "endsAt", "substitutes"]) && leaveStamp(body.startsAt) && leaveStamp(body.endsAt)
        ? { action: "leaveQuote", startsAt: body.startsAt, endsAt: body.endsAt, ...(substitutes && { substitutes }) }
        : null
    case "swapPeople": {
      const { date } = body
      return allowedKeys(body, ["action", "date"]) && validRosterDate(date) ? { action: "swapPeople", date } : null
    }
    case "swapDates": {
      const { date, targetId } = body
      return allowedKeys(body, ["action", "date", "targetId"]) && validRosterDate(date) && (targetId === undefined || personId(targetId))
        ? { action: "swapDates", date, ...(targetId !== undefined && { targetId }) } : null
    }
    case "swapQuote":
    case "swapSubmit": {
      const { date, targetId, targetDate, previousCaseId } = body
      const keys = ["action", "date", "targetId", "targetDate", ...(body.action === "swapSubmit" ? ["reason", "previousCaseId"] : [])]
      if (!allowedKeys(body, keys) || !validRosterDate(date) || !validRosterDate(targetDate)) return null
      if (targetId !== undefined && !personId(targetId)) return null
      const days = { date, ...(targetId !== undefined && { targetId }), targetDate }
      if (body.action === "swapQuote") return { action: "swapQuote", ...days }
      const reason = optionalText(body.reason)
      if (reason === null || (previousCaseId !== undefined && !approvalCaseId(previousCaseId))) return null
      return {
        action: "swapSubmit", ...days,
        ...(reason && { reason }), ...(previousCaseId !== undefined && { previousCaseId }),
      }
    }
  }
  const byDay = body.byDay !== undefined
  if (body.action !== "leaveSubmit" || !allowedKeys(body, ["action", "type", ...(byDay ? ["byDay", "firstDate", "lastDate"]
    : ["startsAt", "endsAt"]), "reason", "lateReason", "previousCaseId", "substitutes"])) {
    return null
  }
  const { type, startsAt, endsAt, previousCaseId } = body
  const reason = optionalText(body.reason)
  const lateReason = optionalText(body.lateReason)
  if (!isLeaveType(type) || reason === null || lateReason === null) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const period = byDay ? parseDays(body) : leaveStamp(startsAt) && leaveStamp(endsAt) ? { startsAt, endsAt } : null
  if (!period) return null
  return {
    action: "leaveSubmit", type, ...period,
    ...(reason && { reason }), ...(lateReason && { lateReason }),
    ...(previousCaseId !== undefined && { previousCaseId }),
    ...(substitutes?.length ? { substitutes } : {}),
  }
}
