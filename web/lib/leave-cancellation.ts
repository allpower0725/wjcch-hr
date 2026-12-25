import {
  leavePeriodLabel, longLeaveDates, taipeiStamp, type CancelPeriod, type LeaveCase, type LeaveRequestBody, type LeaveShift, type LeaveStatus, type LeaveSummary,
  type LeaveType,
} from "./leave-request"
import { offsetDate } from "./roster-calendar"
import { validRosterDate } from "./roster-draft"
import type { RosterChange, SwapPerson } from "./shift-swap"

/** What 銷假 would give back, as the database works it out. */
export type CancelQuote = {
  /** The shifts that are worked again; for 長假 those on the rosters in force now. */
  shifts: LeaveShift[]
  minutes: number
  /** For 長假: the days given back, and how many of them have no effective roster yet. */
  days: number | null
  unrosteredDays: number
  /** Days given back that an effective roster left without a shift. */
  emptyDays: number
  /** The 代班人's days put back as they were. */
  changes: RosterChange[]
  /** The 代班人 who have to agree, in the order they are asked. */
  people: SwapPerson[]
  /** Why it cannot be sent or approved. */
  problem: string | null
}

/** What a 銷假 asks for. A 代班人 sees only the period and their own days. */
export type CancelBody = CancelPeriod & Omit<CancelQuote, "people"> & {
  leaveCaseId: string
  type: LeaveType | null
  /** The shifts of the leave when this was sent, for the one to stop at when it is sent again. */
  beforeShifts: LeaveShift[]
  reason: string | null
  annual: LeaveRequestBody["annual"]
  comp: LeaveRequestBody["comp"]
}

/** One 銷假 as the viewer may see it, from the applicant, a 代班人 or someone on its route. */
export type CancelCase = Omit<LeaveCase, "type" | "leave" | "canCancel" | "cancellations"> & { type: "leave_cancel"; cancel: CancelBody }

/** A 銷假 as a card in 主管簽核. */
export type CancelCard = CancelPeriod & {
  kind: "cancel"
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  type: LeaveType
  substitute: string | null
  submittedAt: string
  closedAt: string | null
  status: LeaveStatus
  blockReason: string | null
}

/** An approved leave to give back: its period as it stands and the shifts it took hours from. */
export type CancelTarget = { caseId: string; type: LeaveType | null; byDay: boolean; startsAt: string; endsAt: string; shifts: LeaveShift[] }

/** The period before 銷假, and what is left of it: the shorter period, or 全部銷假. */
export function cancelPeriods({ byDay, startsAt, endsAt, beforeEndsAt }: Pick<CancelPeriod, "byDay" | "startsAt" | "endsAt" | "beforeEndsAt">) {
  const label = (end: string) => leavePeriodLabel({ byDay, days: null, startsAt, endsAt: end })
  return { before: label(beforeEndsAt), after: endsAt ? label(endsAt) : "全部銷假" }
}

/** When a request is: a leave's period, what a 銷假 makes of it, or nothing for a 調班, whose title has its dates. */
export function applicationPeriod(application: LeaveSummary) {
  if (application.kind === "swap") return ""
  if (application.kind === "leave") return leavePeriodLabel(application)
  const { before, after } = cancelPeriods(application)
  return `${before} → ${after}`
}

/** The first day that can be given back: seven days ago, or the one a returned 銷假 began with when that is earlier. */
function earliest(today: string, since?: string) {
  const week = offsetDate(today, -7)
  return since && since < week ? since : week
}

/** The day a 銷假 begins with: the one after the last that stays, or the first of the leave. */
export const cancelSince = ({ startsAt, lastDate }: { startsAt: string; lastDate: string | null }) =>
  lastDate ? offsetDate(lastDate, 1) : taipeiStamp(startsAt).slice(0, 10)

/** The shifts a leave by shift can stop at, first to last: not its last one, and the next one not too long ago. */
export function stayingShifts(shifts: LeaveShift[], today: string, since?: string) {
  const limit = earliest(today, since)
  return shifts.filter((_, index) => index + 1 < shifts.length && shifts[index + 1].date >= limit)
}

/** Which ways a leave can be given back today: all of it, or only its later part. */
export function cancelWays({ byDay, startsAt, endsAt, shifts }: Pick<CancelTarget, "byDay" | "startsAt" | "endsAt" | "shifts">, today: string, since?: string) {
  const limit = earliest(today, since)
  if (!byDay) return { full: !shifts.length || shifts[0].date >= limit, early: stayingShifts(shifts, today, since).length > 0 }
  const { first, last } = longLeaveDates({ startsAt, endsAt })
  return { full: first >= limit, early: last > first && last >= limit }
}

/** What is wrong with the day chosen as the last one of 長假 that stays; the database checks it again. */
export function lastDayProblem(value: string | null, { startsAt, endsAt }: { startsAt: string; endsAt: string }, today: string,
  since?: string) {
  if (!value || !validRosterDate(value)) return "請選擇最後請假日。"
  const { first, last } = longLeaveDates({ startsAt, endsAt })
  if (value < first || value >= last) return "最後請假日要在原請假期間內，並早於原結束日。"
  const limit = earliest(today, since)
  if (offsetDate(value, 1) < limit) return `只能取消 ${Number(limit.slice(5, 7))} 月 ${Number(limit.slice(8))} 日以後的請假。`
  return undefined
}

/** What the days given back still lack: 2 天沒有班次，5 天還沒有已生效的班表. */
export function cancelGaps({ emptyDays, unrosteredDays }: Pick<CancelQuote, "emptyDays" | "unrosteredDays">) {
  return [emptyDays > 0 && `${emptyDays} 天沒有班次`, unrosteredDays > 0 && `${unrosteredDays} 天還沒有已生效的班表`].filter(Boolean).join("，")
}
