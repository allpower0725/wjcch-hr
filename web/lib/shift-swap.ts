import { clock, dayLabel } from "./attendance"
import { offsetDate, shortRosterDate } from "./roster-calendar"
import { formatLeaveHours, leaveAmountLabel, leaveTypeLabels, type LeaveRoute, type LeaveStatus, type LeaveSummary } from "./leave-request"
import type { CorrectionCase } from "./punch-correction"
import type { RosterSource } from "./roster-draft"

export type { RosterSource } from "./roster-draft"

/** A roster day as the 請假/調班 page shows it: the shift with its first start and last end, or the day off. */
export type DayLabel = { kind: "work" | "off"; code: string | null; name: string | null; start: string | null; end: string | null
  /** The 值班 that goes with the day. */
  duty?: { code: string; name: string } }

/** One day a 調班 or 代班 changes: whose day, which date, and the day before and after. */
export type RosterChange = { employeeId: number; employee: string; date: string; before: DayLabel; after: DayLabel }

export type SwapPerson = { employeeId: number; name: string; unit: string }

/** Who a 調班 is with: a colleague, or nobody when the shift moves to a day off of the applicant's own. */
export type SwapChoice = SwapPerson | "own"
export const ownDayLabel = "不找同仁，改到自己的休假日"

/** How many of the unit work on a day before and after a shift moves to the applicant's own day off. */
export type SwapStaffing = { date: string; before: number; after: number }

/** The applicant's day on the chosen date, and the colleague's work days, or the applicant's own days off, to choose from. sameShift: they
 * work the same shift that day, so there is nothing to trade. */
export type SwapDates = { mine: DayLabel; sameShift?: boolean; dates: { date: string; day: DayLabel }[] }

/** The changes a 調班 or a 代班人 would make, and the first rule it breaks. */
export type SwapQuote = { changes: RosterChange[]; problem: string | null }

/** A 調班, a 代班, or a 銷假 that takes a 代班 back, waiting for this employee to agree; only a 調班 says why. */
export type SwapConfirmation = {
  caseId: string
  kind: "swap" | "substitute" | "cancel"
  applicant: { name: string; unit: string }
  submittedAt: string
  reason: string | null
  changes: RosterChange[]
}

/** What a case does to one person's month, in minutes; leave counts within the scheduled hours. */
export type MonthHours = {
  employeeId: number
  employee: string
  month: string
  scheduledBefore: number
  scheduledAfter: number
  leaveBefore: number
  leaveAfter: number
}

/** One 調班 as the viewer may see it, from the applicant, the colleague or someone on its route. */
export type SwapCase = Omit<CorrectionCase, "type" | "correction"> & {
  type: "shift_swap"
  swap: { date: string; targetDate: string; target: SwapPerson | null; reason: string | null; changes: RosterChange[] }
  /** Only for the managers on the route. */
  hours: MonthHours[] | null
  /** Only for the managers on the route, and only when the shift moves to the applicant's own day off. */
  staffing?: SwapStaffing[] | null
}

/** A 調班 as a card in 主管簽核. */
export type SwapCard = {
  kind: "swap"
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  date: string
  targetDate: string
  target: string | null
  submittedAt: string
  closedAt: string | null
  status: LeaveStatus
  blockReason: string | null
}

export const swapTextLimit = 200
export const declineTextLimit = 500

const trimText = (value: string) => value.replace(/^[ \t\r\n　]+|[ \t\r\n　]+$/g, "")
const length = (value: string) => Array.from(trimText(value)).length

/** Worked hours in a month: the scheduled minutes less the leave, before and after the case, and the change. */
export function monthHoursRow(hours: MonthHours) {
  const before = hours.scheduledBefore - hours.leaveBefore
  const after = hours.scheduledAfter - hours.leaveAfter
  return { before, after, change: after - before }
}

/** The times of a shift: 08:00–17:00, 22:00–次日 06:00, or the real date once when all of it is on the next day: 12/28 00:00–08:00. */
export function shiftTimesText(start: string, end: string, date: string) {
  const next = offsetDate(date, 1)
  return Date.parse(start) >= Date.parse(`${next}T00:00:00+08:00`)
    ? `${shortRosterDate(next)} ${clock(start, next)}–${clock(end, next)}`
    : `${clock(start, date)}–${clock(end, date)}`
}

/** 白班 08:00–17:00, 大夜 22:00–次日 06:00, or the day off's name, and 「＋ 值班」 when the day has one. */
export function dayLabelText(day: DayLabel, date: string) {
  const duty = day.duty ? ` ＋ ${day.duty.name}` : ""
  if (day.kind === "off" || !day.start || !day.end) return (day.name ?? day.code ?? "休假") + duty
  return `${day.name ?? day.code ?? "班次"} ${shiftTimesText(day.start, day.end, date)}${duty}`
}

/** The route of a 調班 or a leave with 代班人: the colleagues agree first, in the order given, then the managers in theirs. */
export function withConfirmSteps(route: LeaveRoute, people: SwapPerson[]): LeaveRoute {
  return {
    ...route,
    steps: [
      ...people.map((person, index) => ({
        position: index + 1, employee: person.name, title: null, action: "confirm" as const, status: "waiting" as const,
        units: [person.unit],
      })),
      ...route.steps.map((step) => ({ ...step, position: step.position + people.length })),
    ],
  }
}

export type SwapForm = { date: string | null; targetId: number | "own" | null; targetDate: string | null; reason: string }
export type SwapProblems = Partial<Record<"date" | "target" | "targetDate" | "reason", string>>

/** The dates whose shift, given away or taken over, has already begun: the case can still be approved, but only on paper. */
export const begunShifts = (changes: RosterChange[], now = Date.now()) => [...new Set(changes
  .filter((change) => [change.before, change.after].some((day) =>
    day?.kind === "work" && day.start && Date.parse(day.start) <= now)).map((change) => change.date))]

/** What is still missing or wrong on the 調班 form; the database checks everything again. */
export function swapProblems(form: SwapForm, today: string): SwapProblems {
  const problems: SwapProblems = {}
  if (!form.date) problems.date = "請選擇調班日期。"
  else if (form.date < today) problems.date = "調班日期不能早於今天。"
  if (form.targetId === null) problems.target = "請選擇調班對象。"
  if (!form.targetDate) problems.targetDate = form.targetId === "own" ? "請選擇要改到哪一天。" : "請選擇對象的日期。"
  if (length(form.reason) > swapTextLimit) problems.reason = `說明最多 ${swapTextLimit} 字。`
  return problems
}

/** Where a marked roster day leads: the case on 請假/調班 for the people in it, in 主管簽核 for its managers. */
export function rosterSourceHref(source: RosterSource, viewerId: number): string | null {
  if (source.people.includes(viewerId)) return `/leave?case=${source.caseId}`
  if (source.reviewers.includes(viewerId)) return `/approvals?type=leave&case=${source.caseId}`
  return null
}

/** What each request to agree to is called, as its tag. */
export const confirmationLabels: Record<SwapConfirmation["kind"], string> = { swap: "調班", substitute: "代班", cancel: "銷假" }

/** The line 待我確認 opens with: who asks, and whether for a 調班, to cover a shift or not to cover it any more. */
export function confirmationSummary({ kind, applicant }: { kind: SwapConfirmation["kind"]; applicant: { name: string } }) {
  if (kind === "swap") return `${applicant.name} 想和你調班`
  return kind === "cancel" ? `${applicant.name} 要銷假，不用你代班了` : `${applicant.name} 請你代班`
}

/** Both days of a 調班: ↔ with the colleague's name, or → to a day off of the applicant's own. */
export function swapTitle({ date, target, targetDate }: { date: string; target: string | null; targetDate: string }) {
  return `調班 ${dayLabel(date)} ${target ? `↔ ${target}` : "→"} ${dayLabel(targetDate)}`
}

/** The title of a request in 我的申請: both days of a 調班, or the type and hours (days for 長假) of a leave or 銷假 with its 代班人. */
export function applicationTitle(application: LeaveSummary) {
  if (application.kind === "swap") return swapTitle(application)
  const title = `${application.kind === "cancel" ? "銷假 " : ""}${leaveTypeLabels[application.type]} ${leaveAmountLabel(application)}`
  return application.substitute ? `${title} · 代班：${application.substitute}` : title
}

/** Why a 不同意 cannot be sent yet: the reason is required and at most 500 characters. */
export function declineProblem(reason: string) {
  if (!trimText(reason)) return "請填寫不同意的原因。"
  if (length(reason) > declineTextLimit) return `原因最多 ${declineTextLimit} 字。`
  return undefined
}

/** 目前簽核人 王小明, or 待 王小明 確認 while the colleague who has to agree has not answered. */
export function waitingText(assignee: string | null, confirming: boolean) {
  if (!assignee) return ""
  return confirming ? `待 ${assignee} 確認` : `目前簽核人 ${assignee}`
}

/** The tag on a roster day an approved 調班 or 代班 changed. */
export const sourceLabel = (source: RosterSource) => source.kind === "swap" ? "調班" : "代班"

/** −8 小時, +1.5 小時, or 不變 for a month whose worked hours a case does not change. */
export function monthHoursText(change: number) {
  if (change === 0) return "不變"
  return `${change < 0 ? "−" : "+"}${formatLeaveHours(Math.abs(change))}`
}
