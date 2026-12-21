import { clock, dayLabel, type Tone } from "./attendance"
import type { CorrectionCase, CorrectionFailure, CorrectionRoute, CorrectionStatus } from "./punch-correction"
import { approvalCaseId } from "./roster-approval"
import { validRosterDate } from "./roster-draft"
import type { LeaveDay } from "./leave-times"
import { declineTextLimit, type DayLabel, type MonthHours, type RosterChange, type SwapConfirmation, type SwapPerson } from "./shift-swap"

/** The leave types in the order the form lists them, the more often used first. */
export const leaveTypes = [
  { key: "annual", label: "特休" },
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
export type LeaveStatus = CorrectionStatus
export type LeaveFailure = CorrectionFailure
export type LeaveRoute = CorrectionRoute

export const leaveTypeLabels = Object.fromEntries(leaveTypes.map((item) => [item.key, item.label])) as Record<LeaveType, string>

export const isLeaveType = (value: unknown): value is LeaveType => leaveTypes.some((item) => item.key === value)

export const leaveStatusLabels: Record<LeaveStatus, string> = {
  submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回",
}

export const leaveStatusTones: Record<LeaveStatus, Tone> = {
  submitted: "notice", approved: "ok", returned: "issue", rejected: "issue", withdrawn: "neutral",
}

export const leaveTextLimit = 200

/** 特休 as the database counts it; without an opening balance there is none, and 特休 cannot be requested. */
export type AnnualLeaveBalance = {
  set: boolean
  openingMinutes: number | null
  setAt: string | null
  balanceMinutes: number | null
  pendingMinutes: number
  availableMinutes: number | null
  nextGrant: { date: string; minutes: number } | null
  hireDate: string | null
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
export type LeaveQuote = { minutes: number; shifts: LeaveShift[]; missingDates: string[]; late: boolean; substitutes?: CoverQuote | null }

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

/** One of the employee's requests in the month, latest first: a leave starting in it, or a 調班 with a date in it. */
export type LeaveApplication =
  | ApplicationBase & {
      kind: "leave"
      type: LeaveType
      startsAt: string
      endsAt: string
      minutes: number
      late: boolean
      /** The 代班人, each once, by the first shift they cover (joined with 、). */
      substitute: string | null
    }
  | ApplicationBase & { kind: "swap"; date: string; targetDate: string; target: string }

/** The shift 打卡紀錄 asked to take leave from, or why that day cannot take leave. */
export type LeavePrefill = { date: string; start: string; end: string } | { date: string; problem: string }

export type MyLeaves = {
  month: string
  today: string
  firstMonth: string
  lastMonth: string
  annual: AnnualLeaveBalance
  monthMinutes: number
  applications: LeaveApplication[]
  /** The days from today to the end of next month the employee works, for the 調班 form. */
  workDays: { date: string; day: DayLabel }[]
  /** The work days a leave can start or end on, from the month (or seven days ago) to the last effective month. */
  leaveDays?: LeaveDay[]
  /** 調班 and 代班 waiting for this employee to agree. */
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
 * shift that has one. A 代班人 does not see the type, the reasons or 特休.
 */
export type LeaveRequestBody = {
  type: LeaveType | null
  startsAt: string
  endsAt: string
  minutes: number
  shifts: LeaveShift[]
  reason: string | null
  lateReason: string | null
  annual: (AnnualLeaveBalance & { afterMinutes: number | null }) | null
  /** By date; empty without 代班人. */
  substitutes: LeaveSubstitute[]
}

/** One leave request as the viewer may see it, from the applicant or from someone on its route. */
export type LeaveCase = Omit<CorrectionCase, "type" | "correction"> & {
  type: "leave"
  leave: LeaveRequestBody
  /** Only for the managers on the route. */
  hours: MonthHours[] | null
}

/** A leave request as a card in 主管簽核. */
export type LeaveCard = {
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

export type LeavePost =
  | { action: "leaveSubmit"; type: LeaveType; startsAt: string; endsAt: string; reason?: string; lateReason?: string;
      previousCaseId?: string; substitutes?: LeaveCover[] }
  | { action: "leaveWithdraw"; caseId: string }
  | { action: "leaveQuote"; startsAt: string; endsAt: string; substitutes?: LeaveCover[] }
  | { action: "swapPeople"; date: string }
  | { action: "swapDates"; date: string; targetId: number }
  | { action: "swapQuote"; date: string; targetId: number; targetDate: string }
  | { action: "swapSubmit"; date: string; targetId: number; targetDate: string; reason?: string; previousCaseId?: string }
  | { action: "swapConfirm"; caseId: string }
  | { action: "swapDecline"; caseId: string; reason: string }

/** The posts that only read, so the API asks for no write scope. */
export const leaveReads = new Set<LeavePost["action"]>(["leaveQuote", "swapPeople", "swapDates", "swapQuote"])

export type LeaveRequest = LeavePost
  | { action: "leaves"; month: string; date?: string }
  | { action: "leaveRoute" }
  | { action: "leaveCase"; caseId: string }

const taipeiOffset = 8 * 3_600_000
const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

/** 8 小時, 3.5 小時: minutes as hours. */
export function formatLeaveHours(minutes: number) {
  return `${Number((minutes / 60).toFixed(2))} 小時`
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

/** 12 月 14 日（一）白班 08:00–17:00: a shift a leave meets, with its scheduled times. */
export function leaveShiftLabel(shift: LeaveShift) {
  return `${dayLabel(shift.date)}${shift.name ?? shift.code ?? "班次"} ${clock(shift.start, shift.date)}–${clock(shift.end, shift.date)}`
}

/** Why 特休 cannot be asked for these minutes: no opening balance yet, or not enough left after what is being approved. */
export function annualProblem(annual: AnnualLeaveBalance, minutes: number) {
  if (!annual.set) return "尚未設定特休起始餘額，請洽人事。"
  if (minutes > (annual.availableMinutes ?? 0)) return "特休餘額不足。"
  return undefined
}

const stampTime = (value: string) => Date.parse(`${value}:00+08:00`)

/** Leave whose start is already past is a late request and needs a reason. */
export function isLateLeave(startsAt: string, now: Date) {
  return stampTime(startsAt) < now.getTime()
}

/** The text as the database keeps it: spaces, tabs, line breaks and full-width spaces trimmed from both ends. */
export const trimLeaveText = (value: string) => value.replace(/^[ \t\r\n　]+|[ \t\r\n　]+$/g, "")

const length = (value: string) => Array.from(value).length

const addDays = (date: string, days: number) => new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10)

export type LeaveForm = { type: string; startsAt: string; endsAt: string; reason: string; lateReason: string }
export type LeaveProblems = Partial<Record<keyof LeaveForm, string>>

/**
 * What is wrong with the leave form as filled so far, by field; the database checks everything again. Times sit on the
 * half hour unless they are in allowed, the start or end of a shift that is off the grid.
 */
export function leaveProblems(form: LeaveForm, now: Date, today: string, allowed: string[] = []): LeaveProblems {
  const problems: LeaveProblems = {}
  const onGrid = (value: string) => leaveStamp(value) && (["00", "30"].includes(value.slice(14)) || allowed.includes(value))
  if (!isLeaveType(form.type)) problems.type = "請選擇假別。"
  if (!form.startsAt) problems.startsAt = "請選擇開始時間。"
  else if (!onGrid(form.startsAt)) problems.startsAt = "請以半小時為單位選擇時間。"
  else if (form.startsAt.slice(0, 10) < addDays(today, -7)) problems.startsAt = "只能補申請 7 天內的請假。"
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
  const substitutes = body.substitutes === undefined ? undefined : parseCovers(body.substitutes)
  if (substitutes === null) return null
  switch (body.action) {
    case "leaveWithdraw":
    case "swapConfirm":
      return allowedKeys(body, ["action", "caseId"]) && approvalCaseId(body.caseId) ? { action: body.action, caseId: body.caseId } : null
    case "swapDecline": {
      if (!allowedKeys(body, ["action", "caseId", "reason"]) || !approvalCaseId(body.caseId) || typeof body.reason !== "string") return null
      const reason = trimLeaveText(body.reason)
      return reason && length(reason) <= declineTextLimit ? { action: "swapDecline", caseId: body.caseId, reason } : null
    }
    case "leaveQuote":
      return allowedKeys(body, ["action", "startsAt", "endsAt", "substitutes"]) && leaveStamp(body.startsAt) && leaveStamp(body.endsAt)
        ? { action: "leaveQuote", startsAt: body.startsAt, endsAt: body.endsAt, ...(substitutes && { substitutes }) }
        : null
    case "swapPeople": {
      const { date } = body
      return allowedKeys(body, ["action", "date"]) && validRosterDate(date) ? { action: "swapPeople", date } : null
    }
    case "swapDates": {
      const { date, targetId } = body
      return allowedKeys(body, ["action", "date", "targetId"]) && validRosterDate(date) && personId(targetId)
        ? { action: "swapDates", date, targetId } : null
    }
    case "swapQuote":
    case "swapSubmit": {
      const { date, targetId, targetDate, previousCaseId } = body
      const keys = ["action", "date", "targetId", "targetDate", ...(body.action === "swapSubmit" ? ["reason", "previousCaseId"] : [])]
      if (!allowedKeys(body, keys) || !validRosterDate(date) || !personId(targetId) || !validRosterDate(targetDate)) return null
      if (body.action === "swapQuote") return { action: "swapQuote", date, targetId, targetDate }
      const reason = optionalText(body.reason)
      if (reason === null || (previousCaseId !== undefined && !approvalCaseId(previousCaseId))) return null
      return {
        action: "swapSubmit", date, targetId, targetDate,
        ...(reason && { reason }), ...(previousCaseId !== undefined && { previousCaseId }),
      }
    }
  }
  if (body.action !== "leaveSubmit"
    || !allowedKeys(body, ["action", "type", "startsAt", "endsAt", "reason", "lateReason", "previousCaseId", "substitutes"])) {
    return null
  }
  const { type, startsAt, endsAt, previousCaseId } = body
  const reason = optionalText(body.reason)
  const lateReason = optionalText(body.lateReason)
  if (!isLeaveType(type) || !leaveStamp(startsAt) || !leaveStamp(endsAt) || reason === null || lateReason === null) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  return {
    action: "leaveSubmit", type, startsAt, endsAt,
    ...(reason && { reason }), ...(lateReason && { lateReason }),
    ...(previousCaseId !== undefined && { previousCaseId }),
    ...(substitutes?.length ? { substitutes } : {}),
  }
}
