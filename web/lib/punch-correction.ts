import { clock, endpointLabel, type AttendanceEndpoint, type AttendancePunch, type AttendanceShift, type Tone } from "./attendance"
import { approvalCaseId, isHospitalAction, type ApprovalEvent, type ApprovalStep, type HospitalAction, type HospitalRecipient } from "./roster-approval"
import { validRosterDate } from "./roster-draft"

export type CorrectionEnd = "in" | "out"
export type CorrectionStatus = "submitted" | "approved" | "returned" | "rejected" | "withdrawn"
export type CorrectionFailure = { status: number; error: string }

/** A shift with an end that can still be corrected; pending maps an end to the case being approved for it. */
export type CorrectionShift = {
  date: string
  shift: AttendanceShift
  apply: CorrectionEnd[]
  pending: Partial<Record<CorrectionEnd, string>>
}

/** One of the employee's corrections in the month, newest first; shift is the day as judged when it was sent. */
export type CorrectionApplication = {
  caseId: string
  date: string
  status: CorrectionStatus
  assignee: string | null
  shift: AttendanceShift
  inAt: string | null
  outAt: string | null
  submittedAt: string
  blockReason: string | null
}

export type CorrectionMonth = {
  month: string
  today: string
  firstMonth: string
  lastMonth: string
  hasAccount: boolean
  exempt: boolean
  shifts: CorrectionShift[]
  applications: CorrectionApplication[]
}

/** The route a correction sent now would take. */
export type CorrectionRoute = { blockReason: string | null; steps: ApprovalStep[] }

/** What was asked: the day as judged when it was sent, that day's punches, the corrected times and why. */
export type CorrectionRequestBody = {
  date: string
  shift: AttendanceShift
  punches: AttendancePunch[]
  inAt: string | null
  outAt: string | null
  reason: string
}

/** One correction as the viewer may see it, from the applicant or from someone on its route. */
export type CorrectionCase = {
  caseId: string
  type: "punch_correction"
  status: CorrectionStatus
  submittedAt: string
  closedAt: string | null
  applicant: { employeeId: number; employeeNo: string; name: string; unit: string }
  initiatorRole: string | null
  blockReason: string | null
  position: number | null
  assignee: string | null
  canReview: boolean
  canReturn: boolean
  canReject: boolean
  needsHospitalAction: boolean
  hospitalRecipient: HospitalRecipient | null
  canWithdraw: boolean
  canResubmit: boolean
  /** The colleague asked to agree to a 調班 or to cover a shift can agree or decline while their step waits. */
  canConfirm?: boolean
  canDecline?: boolean
  previousCaseId: string | null
  steps: ApprovalStep[]
  events: ApprovalEvent[]
  correction: CorrectionRequestBody
}

/** A correction as a card in 主管簽核. */
export type CorrectionCard = {
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  date: string
  shift: AttendanceShift
  inAt: string | null
  outAt: string | null
  submittedAt: string
  closedAt: string | null
  status: CorrectionStatus
  blockReason: string | null
}

export type CorrectionPost =
  | { action: "correctionSubmit"; date: string; inAt?: string; outAt?: string; reason: string; previousCaseId?: string }
  | { action: "correctionWithdraw"; caseId: string }

export type CorrectionRequest = CorrectionPost
  | { action: "corrections"; month: string }
  | { action: "correctionRoute" }
  | { action: "correctionCase"; caseId: string }

export type ApprovalInbox = { waiting: CorrectionCard[]; notices: CorrectionCard[]; recent: CorrectionCard[] }

export type ApprovalCaseRequest =
  | { action: "approvalInbox"; type: "punch_correction" | "profile_change" | "leave" }
  | { action: "approvalCase"; caseId: string }
  | { action: "approvalReview"; caseId: string; decision: "approve" | "return" | "reject"; position: number; reason: string;
      hospitalAction?: HospitalAction }

export const correctionStatusLabels: Record<CorrectionStatus, string> = {
  submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回",
}

export const correctionStatusTones: Record<CorrectionStatus, Tone> = {
  submitted: "notice", approved: "ok", returned: "issue", rejected: "issue", withdrawn: "neutral",
}

export const correctionEndLabels: Record<CorrectionEnd, string> = { in: "上班", out: "下班" }

export const correctionReasonLimit = 200

/** A correction range in ISO time, with whether each limit itself is allowed. */
export type Bounds = { min: string; max: string; minInclusive: boolean; maxInclusive: boolean }

const hour = 3_600_000
const taipeiOffset = 8 * hour
const timeOfDay = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/
const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

const taipeiDay = (ms: number) => new Date(ms + taipeiOffset).toISOString().slice(0, 10)
const nextDay = (date: string) => new Date(Date.parse(date + "T00:00:00Z") + 24 * hour).toISOString().slice(0, 10)

/** The times each end may take: from two hours before the start to the end, and from the start to four hours after. */
export function correctionBounds(shift: AttendanceShift): Record<CorrectionEnd, Bounds> {
  const start = Date.parse(shift.start ?? "")
  const end = Date.parse(shift.end ?? "")
  const at = (ms: number) => new Date(ms).toISOString()
  return {
    in: { min: at(start - 2 * hour), max: at(end), minInclusive: true, maxInclusive: false },
    out: { min: at(start), max: at(end + 4 * hour), minInclusive: false, maxInclusive: true },
  }
}

/**
 * A time of day (HH:MM) as the Taipei date and time inside the range, as YYYY-MM-DDTHH:MM, or null outside it. A range
 * longer than a day reaches some times twice: the clock-in takes the first, the clock-out the last.
 */
export function resolveCorrectionTime(time: string, bounds: Bounds, prefer: "first" | "last" = "first"): string | null {
  if (!timeOfDay.test(time)) return null
  const min = Date.parse(bounds.min)
  const max = Date.parse(bounds.max)
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  const matches: string[] = []
  for (let date = taipeiDay(min); date <= taipeiDay(max); date = nextDay(date)) {
    const ms = Date.parse(`${date}T${time}:00+08:00`)
    if ((bounds.minInclusive ? ms >= min : ms > min) && (bounds.maxInclusive ? ms <= max : ms < max)) {
      matches.push(`${date}T${time}`)
    }
  }
  return (prefer === "first" ? matches[0] : matches.at(-1)) ?? null
}

/** 次日 or 前一日 when a corrected time falls on another day than the work date. */
export function correctionTimeNote(resolved: string, workDate: string) {
  const offset = Math.round((Date.parse(resolved.slice(0, 10)) - Date.parse(workDate)) / (24 * hour))
  if (offset === 1) return "次日"
  if (offset === -1) return "前一日"
  if (offset === 0) return ""
  return `${Number(resolved.slice(5, 7))}/${Number(resolved.slice(8, 10))}`
}

/** The reason as the database keeps it: spaces, tabs, line breaks and full-width spaces trimmed from both ends. */
export const trimCorrectionReason = (value: string) => value.replace(/^[ \t\r\n　]+|[ \t\r\n　]+$/g, "")

export type CorrectionInput = { in: boolean; inTime: string | null; out: boolean; outTime: string | null; reason: string }
export type CorrectionProblems = Partial<Record<"ends" | CorrectionEnd | "reason", string>>

/** What is wrong with the form as filled so far, by field; the database checks everything again. */
export function correctionProblems(input: CorrectionInput, shift: AttendanceShift, now: Date): CorrectionProblems {
  const problems: CorrectionProblems = {}
  if (!input.in && !input.out) problems.ends = "請選擇要補打卡的上班或下班。"
  const bounds = correctionBounds(shift)
  const resolved: Partial<Record<CorrectionEnd, number>> = {}
  for (const end of ["in", "out"] as const) {
    if (!input[end]) continue
    const time = input[end === "in" ? "inTime" : "outTime"]
    const name = correctionEndLabels[end]
    if (!time) {
      problems[end] = `請輸入${name}時間。`
      continue
    }
    const value = resolveCorrectionTime(time, bounds[end], end === "in" ? "first" : "last")
    if (!value) {
      problems[end] = end === "in" ? "上班時間要在班次開始前 2 小時到班次結束之間。" : "下班時間要在班次開始後到班次結束後 4 小時之間。"
      continue
    }
    resolved[end] = Date.parse(`${value}:00+08:00`)
  }
  if (resolved.in !== undefined && resolved.out !== undefined && resolved.in >= resolved.out) {
    problems.in = "上班時間要早於下班時間。"
  }
  for (const end of ["in", "out"] as const) {
    const at = resolved[end]
    if (at !== undefined && !problems[end] && at > now.getTime()) problems[end] = "補打卡時間不能晚於現在。"
  }
  const reason = trimCorrectionReason(input.reason)
  if (!reason) problems.reason = "請填寫原因。"
  else if (Array.from(reason).length > correctionReasonLimit) problems.reason = `原因最多 ${correctionReasonLimit} 字。`
  return problems
}

/** What each end of a listed shift needs: its problem while it can be corrected, or that a correction is pending. */
export function correctionEnds({ shift, apply, pending }: CorrectionShift): { end: CorrectionEnd; label: string; tone: Tone }[] {
  return (["in", "out"] as const).flatMap((end): { end: CorrectionEnd; label: string; tone: Tone }[] => {
    const point = shift[end]
    if (apply.includes(end) && point) return [{ end, label: correctionEndLabels[end] + endpointLabel(point), tone: "issue" }]
    if (pending[end]) return [{ end, label: `${correctionEndLabels[end]}補打卡簽核中`, tone: "notice" }]
    return []
  })
}

/** 上班 07:06 遲到 66 分鐘, 下班 缺卡, 上班 05:58 補打卡: one end as judged. */
export function judgedEnd(end: CorrectionEnd, point: AttendanceEndpoint | undefined, workDate: string) {
  const name = correctionEndLabels[end]
  if (!point) return `${name} 未判定`
  const at = point.at ? clock(point.at, workDate) + " " : ""
  return `${name} ${at}${point.corrected ? "補打卡" : endpointLabel(point)}`
}

/** 上班 07:06 → 05:58, 下班 缺卡 → 次日 06:10: one end as judged when sent, and the time asked for. */
export function requestedEnd(end: CorrectionEnd, point: AttendanceEndpoint | undefined, at: string, workDate: string) {
  const before = point?.at ? clock(point.at, workDate) : point ? endpointLabel(point) : "未判定"
  return `${correctionEndLabels[end]} ${before} → ${clock(at, workDate)}`
}

/** A moment as HH:MM in Taipei, the value a time input shows. */
export function taipeiClock(value: string) {
  return new Date(Date.parse(value) + taipeiOffset).toISOString().slice(11, 16)
}

const allowed = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key))
const correctionStamp = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const date = stamp.exec(value)?.[1]
  return date !== undefined && validRosterDate(date)
}

/** A request from the 補打卡 page, or null when it is not one the API sends on. */
export function parseCorrectionPost(value: unknown): CorrectionPost | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.action === "correctionWithdraw") {
    return allowed(body, ["action", "caseId"]) && approvalCaseId(body.caseId) ? { action: "correctionWithdraw", caseId: body.caseId } : null
  }
  if (body.action !== "correctionSubmit" || !allowed(body, ["action", "date", "inAt", "outAt", "reason", "previousCaseId"])) return null
  const { date, inAt, outAt, reason, previousCaseId } = body
  if (!validRosterDate(date) || typeof reason !== "string") return null
  if ((inAt !== undefined && !correctionStamp(inAt)) || (outAt !== undefined && !correctionStamp(outAt))) return null
  if (inAt === undefined && outAt === undefined) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const trimmed = trimCorrectionReason(reason)
  if (!trimmed || Array.from(trimmed).length > correctionReasonLimit) return null
  return {
    action: "correctionSubmit", date,
    ...(inAt !== undefined && { inAt }), ...(outAt !== undefined && { outAt }),
    reason: trimmed,
    ...(previousCaseId !== undefined && { previousCaseId }),
  }
}

const reviewDecisions = ["approve", "return", "reject"] as const

/** A review from 主管簽核's punch corrections, or null when it is not one the API sends on. */
export function parseApprovalCasePost(value: unknown): Extract<ApprovalCaseRequest, { action: "approvalReview" }> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.action !== "approvalReview" || !allowed(body, ["action", "caseId", "decision", "position", "reason", "hospitalAction"])) return null
  const { caseId, decision, position, reason, hospitalAction } = body
  const choice = reviewDecisions.find((item) => item === decision)
  if (!approvalCaseId(caseId) || !choice || typeof reason !== "string" || Array.from(reason).length > 500) return null
  if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > 2147483647) return null
  if (hospitalAction !== undefined && (choice !== "approve" || !isHospitalAction(hospitalAction))) return null
  const trimmed = reason.trim()
  if (choice !== "approve" && !trimmed) return null
  return { action: "approvalReview", caseId, decision: choice, position, reason: trimmed, ...(isHospitalAction(hospitalAction) && { hospitalAction }) }
}
