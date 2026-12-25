import {
  clock, endpointLabel, pointLabel, pointSide, shiftPoints, type AttendanceEndpoint, type AttendancePunch, type AttendanceShift,
  type PointKey, type Tone,
} from "./attendance"
import { minutesBetween, overtimeDate, type OvertimeResult } from "./overtime"
import { approvalCaseId, isHospitalAction, type ApprovalEvent, type ApprovalStep, type HospitalAction, type HospitalRecipient } from "./roster-approval"
import { validRosterDate } from "./roster-draft"

/** in and out of the shift, or out1 and in1 around its first break, and so on. */
export type CorrectionEnd = PointKey
export type CorrectionStatus = "submitted" | "approved" | "returned" | "rejected" | "withdrawn" | "dropped"
export type CorrectionFailure = { status: number; error: string }

/**
 * A shift with an end that can still be corrected; pending maps an end to the case being approved for it. overtimeCaseId:
 * it is approved overtime instead, as overtimeCorrection makes it.
 */
export type CorrectionShift = {
  date: string
  overtimeCaseId?: string
  shift: AttendanceShift
  apply: CorrectionEnd[]
  pending: Partial<Record<CorrectionEnd, string>>
}

/** The times asked for around a break of the shift, by when it was when the correction was sent. */
export type CorrectionBreak = { no: number; start: string; end: string; outAt: string | null; inAt: string | null }

/** What a correction asks for: the ends of the shift and those around its breaks, with the shift as judged when sent. */
export type CorrectionTimes = {
  shift: AttendanceShift
  inAt: string | null
  outAt: string | null
  breaks?: CorrectionBreak[]
}

/** One of the employee's corrections in the month, newest first; shift is the day as judged when it was sent. */
export type CorrectionApplication = CorrectionTimes & {
  caseId: string
  date: string
  status: CorrectionStatus
  assignee: string | null
  submittedAt: string
  blockReason: string | null
}

/** Approved overtime of the month with an end that can still be corrected or a correction being approved. */
export type OvertimeCorrectionItem = { caseId: string; date: string; startsAt: string; endsAt: string; result: OvertimeResult }

/** One of the employee's corrections of overtime in the month, newest first. */
export type OvertimeCorrectionApplication = Omit<CorrectionApplication, "shift" | "breaks"> & {
  overtimeCaseId: string
  startsAt: string
  endsAt: string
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
  overtime?: OvertimeCorrectionItem[]
  overtimeApplications?: OvertimeCorrectionApplication[]
}

/** The route a correction sent now would take. */
export type CorrectionRoute = { blockReason: string | null; steps: ApprovalStep[] }

/** What was asked: the day as judged when it was sent, that day's punches, the corrected times and why. */
export type CorrectionRequestBody = CorrectionTimes & {
  date: string
  punches: AttendancePunch[]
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
  /** 取消申請: returned to the applicant and not sent again, however long ago. */
  canDrop: boolean
  /** The colleague asked to agree to a 調班 or to cover a shift can agree or decline while their step waits. */
  canConfirm?: boolean
  canDecline?: boolean
  previousCaseId: string | null
  steps: ApprovalStep[]
  events: ApprovalEvent[]
  correction: CorrectionRequestBody
}

/** What was asked for overtime: what it came to when it was sent, that day's punches, the corrected times and why. */
export type OvertimeCorrectionBody = {
  date: string
  overtime: { caseId: string; startsAt: string; endsAt: string; minutes: number }
  result: OvertimeResult
  punches: { at: string }[]
  inAt: string | null
  outAt: string | null
  reason: string
}
export type OvertimeCorrectionCase = Omit<CorrectionCase, "type" | "correction"> & { type: "overtime_correction"; correction: OvertimeCorrectionBody }

/** A correction as a card in 主管簽核. */
export type CorrectionCard = CorrectionTimes & {
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  date: string
  submittedAt: string
  closedAt: string | null
  status: CorrectionStatus
  blockReason: string | null
}

/** A correction of overtime as a card in 主管簽核, listed with those of shifts. */
export type OvertimeCorrectionCard = Omit<CorrectionCard, "shift" | "breaks"> & { overtime: { startsAt: string; endsAt: string } }
export const isOvertimeCard = (card: CorrectionCard | OvertimeCorrectionCard): card is OvertimeCorrectionCard => "overtime" in card

type PostedBreak = { no: number; outAt?: string; inAt?: string }
/** On a withdrawal: the request was returned, and 取消申請 closes it for good. */
export type Returned = { returned?: true }
type PostedTimes = { inAt?: string; outAt?: string; breaks?: PostedBreak[] }

export type CorrectionPost =
  | { action: "correctionSubmit"; date: string; overtimeCaseId?: string; reason: string; previousCaseId?: string } & PostedTimes
  | { action: "correctionWithdraw"; caseId: string } & Returned

export type CorrectionRequest = CorrectionPost
  | { action: "corrections"; month: string }
  | { action: "correctionRoute" }
  | { action: "correctionCase"; caseId: string }

export type ApprovalInbox = Record<"waiting" | "notices" | "recent", (CorrectionCard | OvertimeCorrectionCard)[]>

export type ApprovalCaseRequest =
  | { action: "approvalInbox"; type: "punch_correction" | "profile_change" | "leave" | "overtime" }
  | { action: "approvalCase"; caseId: string }
  | { action: "approvalReview"; caseId: string; decision: "approve" | "return" | "reject"; position: number; reason: string;
      hospitalAction?: HospitalAction }

export const correctionStatusLabels: Record<CorrectionStatus, string> = {
  submitted: "簽核中", approved: "已核准", returned: "已退回", rejected: "已駁回", withdrawn: "已取回",
  dropped: "已取消",
}

export const correctionStatusTones: Record<CorrectionStatus, Tone> = {
  submitted: "notice", approved: "ok", returned: "issue", rejected: "issue", withdrawn: "neutral",
  dropped: "neutral",
}

/**
 * Why a request on 主管簽核 stands still. The cards say an administrator has to deal with a manager who left; the applicant
 * can, by taking the request back.
 */
export const blockText = (reason: string | null) => reason === "目前關卡的簽核人已失效，需由管理者處理。"
  ? "簽核人已失效，請申請人取回後重新送出。" : reason

export const correctionReasonLimit = 200

/** A correction range in ISO time, with whether each limit itself is allowed. */
export type Bounds = { min: string; max: string; minInclusive: boolean; maxInclusive: boolean }

const hour = 3_600_000
const taipeiOffset = 8 * hour
const timeOfDay = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/
const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

const taipeiDay = (ms: number) => new Date(ms + taipeiOffset).toISOString().slice(0, 10)
const nextDay = (date: string) => new Date(Date.parse(date + "T00:00:00Z") + 24 * hour).toISOString().slice(0, 10)

/**
 * The times each end may take: from two hours before the start to the end, and from the start to four hours after. Each end
 * of a shift with breaks stays within the parts beside it: the clock-in before the first break, the clock-out after the
 * last, those around a break between the break before and the one after.
 */
export function correctionBounds(shift: AttendanceShift) {
  const start = Date.parse(shift.start ?? "")
  const end = Date.parse(shift.end ?? "")
  const at = (ms: number) => new Date(ms).toISOString()
  const breaks = (shift.breaks ?? []).map((item) => ({ no: item.no, start: Date.parse(item.start), end: Date.parse(item.end) }))
  const bounds: { in: Bounds; out: Bounds } & Partial<Record<CorrectionEnd, Bounds>> = {
    in: { min: at(start - 2 * hour), max: at(breaks[0]?.start ?? end), minInclusive: true, maxInclusive: false },
    out: { min: at(breaks.at(-1)?.end ?? start), max: at(end + 4 * hour), minInclusive: false, maxInclusive: true },
  }
  breaks.forEach((item, index) => {
    bounds[`out${item.no}`] = { min: at(breaks[index - 1]?.end ?? start), max: at(item.end), minInclusive: false, maxInclusive: true }
    bounds[`in${item.no}`] = { min: at(item.start), max: at(breaks[index + 1]?.start ?? end), minInclusive: true, maxInclusive: false }
  })
  return bounds
}

/** The time filled in for an end as its Taipei date and time, or null outside its range. */
export function resolveCorrectionEnd(end: CorrectionEnd, time: string, shift: AttendanceShift) {
  const range = correctionBounds(shift)[end]
  return range ? resolveCorrectionTime(time, range, pointSide(end) === "in" ? "first" : "last") : null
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

/** A label that starts with a time takes a space after the Chinese before it. */
const spaced = (label: string) => (label.includes(" ") ? " " : "") + label

/** Each end that can be corrected, whether it is ticked and the time filled in for it. */
export type CorrectionInput = { ends: Partial<Record<CorrectionEnd, { on: boolean; time: string | null }>>; reason: string }
export type CorrectionProblems = Partial<Record<"ends" | CorrectionEnd | "reason", string>>

/** What is wrong with the form as filled so far, by field; the database checks everything again. */
export function correctionProblems(input: CorrectionInput, { date, shift, overtimeCaseId }: Pick<CorrectionShift, "date" | "shift" | "overtimeCaseId">,
  now: Date) {
  const problems: CorrectionProblems = {}
  const ticked = shiftPoints(shift, date).filter(({ key }) => input.ends[key]?.on)
  if (!ticked.length) problems.ends = "請選擇要補打卡的上班或下班。"
  const bounds = correctionBounds(shift)
  const split = Boolean(shift.breaks?.length)
  const noun = overtimeCaseId ? "加班" : "班次"
  const resolved: { key: CorrectionEnd; label: string; at: number }[] = []
  for (const { key, label } of ticked) {
    const time = input.ends[key]?.time
    if (!time) {
      problems[key] = `請輸入${spaced(label)}時間。`
      continue
    }
    const value = resolveCorrectionEnd(key, time, shift)
    if (!value) {
      const range = bounds[key]
      problems[key] = split && range ? `${label}時間要在 ${clock(range.min, date)} 到 ${clock(range.max, date)} 之間。`
        : key === "in" ? `上班時間要在${noun}開始前 2 小時到${noun}結束之間。`
          : `下班時間要在${noun}開始後到${noun}結束後 4 小時之間。`
      continue
    }
    resolved.push({ key, label, at: Date.parse(`${value}:00+08:00`) })
  }
  resolved.forEach(({ key, label, at }, index) => {
    const before = resolved[index - 1]
    if (!before || at > before.at) return
    if (split) problems[key] = `${label}時間要晚於${spaced(before.label)}時間。`
    else problems.in = "上班時間要早於下班時間。"
  })
  for (const { key, at } of resolved) {
    if (!problems[key] && at > now.getTime()) problems[key] = "補打卡時間不能晚於現在。"
  }
  const reason = trimCorrectionReason(input.reason)
  if (!reason) problems.reason = "請填寫原因。"
  else if (Array.from(reason).length > correctionReasonLimit) problems.reason = `原因最多 ${correctionReasonLimit} 字。`
  return problems
}

/**
 * Approved overtime as the form takes a shift, on the day it starts: an end after the start or before the end of the time
 * approved is late or early.
 */
export function overtimeCorrection({ caseId, startsAt, endsAt, result }: OvertimeCorrectionItem): CorrectionShift {
  const { inAt, inCorrected, outAt, outCorrected, apply, pending } = result
  const judge = (at: string | null, late: "late" | "early", minutes: number, corrected: boolean): AttendanceEndpoint =>
    !at ? { state: "missing" } : { state: minutes > 0 ? late : "ok", at, ...(minutes > 0 && { minutes }), ...(corrected && { corrected }) }
  return {
    date: overtimeDate(startsAt), overtimeCaseId: caseId, apply, pending,
    shift: {
      kind: "work", name: "加班", segments: [{ start: startsAt, end: endsAt }], start: startsAt, end: endsAt, phase: "closed",
      in: judge(inAt, "late", inAt ? minutesBetween(startsAt, inAt) : 0, inCorrected),
      out: judge(outAt, "early", outAt ? minutesBetween(outAt, endsAt) : 0, outCorrected),
    },
  }
}

/** The ends the form lists: every end of a shift, and those of overtime that need a punch of their own. */
export function correctionPoints({ date, shift, overtimeCaseId, apply, pending }: CorrectionShift) {
  const points = shiftPoints(shift, date)
  return overtimeCaseId ? points.filter(({ key, point }) => apply.includes(key) || pending[key] || point.at) : points
}

/** 18:47，早於核准時段 13 分鐘, 缺卡, 18:47 補打卡: how one end of overtime stands against the time approved. */
function overtimePoint({ state, at, minutes, corrected }: AttendanceEndpoint, date: string) {
  if (!at) return "缺卡"
  const time = clock(at, date) + (corrected ? " 補打卡" : "")
  return state === "late" ? `${time}，晚於核准時段 ${minutes} 分鐘` : state === "early" ? `${time}，早於核准時段 ${minutes} 分鐘` : time
}

/** What each end of a listed shift needs: its problem while it can be corrected, or that a correction is pending. */
export function correctionEnds({ date, shift, overtimeCaseId, apply, pending }: CorrectionShift) {
  return shiftPoints(shift, date).flatMap(({ key, label, point }): { end: CorrectionEnd; label: string; tone: Tone }[] => {
    if (apply.includes(key) && overtimeCaseId) {
      return [{ end: key, label: point.at ? `${label} ${overtimePoint(point, date)}` : `缺${label}卡`, tone: "issue" }]
    }
    if (apply.includes(key)) return [{ end: key, label: label + endpointLabel(point), tone: "issue" }]
    if (pending[key]) return [{ end: key, label: `${label}補打卡簽核中`, tone: "notice" }]
    return []
  })
}

/** 07:06 遲到 66 分鐘, 缺卡, 05:58 補打卡: how one end was judged. */
export function judgedPoint(point: AttendanceEndpoint, workDate: string) {
  const at = point.at ? clock(point.at, workDate) + " " : ""
  return at + (point.corrected ? "補打卡" : endpointLabel(point))
}

/** How an end the form lists was judged. */
export const judgedEnd = ({ overtimeCaseId, date }: CorrectionShift, point: AttendanceEndpoint) =>
  overtimeCaseId ? overtimePoint(point, date) : judgedPoint(point, date)

/** 補上班 16:58, 補下班 次日 02:10: the times a correction of overtime asks for. */
export function askedOvertimeEnds({ inAt, outAt }: { inAt: string | null; outAt: string | null }, startsAt: string) {
  const time = (at: string) => clock(at, overtimeDate(startsAt))
  return [...(inAt ? [`補上班 ${time(inAt)}`] : []), ...(outAt ? [`補下班 ${time(outAt)}`] : [])]
}

/** Each end with its text: 上班 07:06, or 上班：07:06 and 12:00 下班：12:01 where some of the labels hold a time themselves. */
function namedEnds(ends: { label: string; text: string }[]) {
  const mark = ends.some(({ label }) => label.includes(" ")) ? "：" : " "
  return ends.map(({ label, text }) => label + mark + text)
}

/** 上班 07:06 遲到 66 分鐘, 下班 缺卡: every end of the shift as judged. */
export const judgedEnds = (shift: AttendanceShift, workDate: string) =>
  namedEnds(shiftPoints(shift, workDate).map(({ label, point }) => ({ label, text: judgedPoint(point, workDate) })))

/** The ends a correction asks for in order of time, each as judged when it was sent and with the time asked for. */
export function askedEnds({ shift, inAt, outAt, breaks = [] }: CorrectionTimes, workDate: string) {
  const entry = (end: CorrectionEnd, point: AttendanceEndpoint | undefined, at: string | null) =>
    at ? [{ end, label: pointLabel(end, { breaks }, workDate), point, at }] : []
  return [
    ...entry("in", shift.in, inAt),
    ...breaks.flatMap((item) => {
      const judged = shift.breaks?.find(({ no }) => no === item.no)
      return [...entry(`out${item.no}`, judged?.out, item.outAt), ...entry(`in${item.no}`, judged?.in, item.inAt)]
    }),
    ...entry("out", shift.out, outAt),
  ]
}

/** 上班 07:06 → 05:58, 下班 缺卡 → 次日 06:10: each end as judged when sent, and the time asked for. */
export const requestedEnds = (asked: CorrectionTimes, workDate: string) =>
  namedEnds(askedEnds(asked, workDate).map(({ label, point, at }) => {
    const before = point?.at ? clock(point.at, workDate) : point ? endpointLabel(point) : "未判定"
    return { label, text: `${before} → ${clock(at, workDate)}` }
  }))

/** 上班, 上班與下班, or 上班、12:00 下班與 15:00 上班 in the middle of a sentence. */
export function endsText(labels: string[]) {
  return labels.map((label, index) =>
    index === 0 ? spaced(label) : index === labels.length - 1 ? `與${spaced(label)}` : `、${label}`).join("")
}

/** The times resolved for the ticked ends as the API takes them. */
export function postedTimes(times: { end: CorrectionEnd; at: string }[]): PostedTimes {
  const posted: PostedTimes = {}
  const breaks = new Map<number, PostedBreak>()
  for (const { end, at } of times) {
    const side = pointSide(end)
    const no = Number(end.slice(side.length))
    if (!no) posted[`${side}At`] = at
    else breaks.set(no, { ...(breaks.get(no) ?? { no }), [`${side}At`]: at })
  }
  return breaks.size ? { ...posted, breaks: [...breaks.values()] } : posted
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

function parsePostedBreaks(value: unknown): PostedBreak[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 9) return null
  const breaks: PostedBreak[] = []
  for (const item of value as unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    const { no, outAt, inAt } = entry
    if (!allowed(entry, ["no", "outAt", "inAt"]) || typeof no !== "number" || !Number.isInteger(no) || no < 1 || no > 9) return null
    if (breaks.some((other) => other.no === no) || (outAt === undefined && inAt === undefined)) return null
    if ((outAt !== undefined && !correctionStamp(outAt)) || (inAt !== undefined && !correctionStamp(inAt))) return null
    breaks.push({ no, ...(outAt !== undefined && { outAt }), ...(inAt !== undefined && { inAt }) })
  }
  return breaks
}

/** 取回, or 取消申請 on a returned request. */
export function parseWithdraw<A extends string>(action: A, body: Record<string, unknown>): { action: A; caseId: string } & Returned | null {
  const { caseId, returned } = body
  if (!allowed(body, ["action", "caseId", "returned"]) || !approvalCaseId(caseId) || (returned !== undefined && returned !== true)) return null
  return { action, caseId, ...(returned && { returned }) }
}

/** A request from the 補打卡 page, or null when it is not one the API sends on. */
export function parseCorrectionPost(value: unknown): CorrectionPost | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.action === "correctionWithdraw") {
    return parseWithdraw("correctionWithdraw", body)
  }
  if (body.action !== "correctionSubmit" || !allowed(body, ["action", "date", "overtimeCaseId", "inAt", "outAt", "breaks", "reason",
    "previousCaseId"])) return null
  const { date, overtimeCaseId, inAt, outAt, reason, previousCaseId } = body
  if (!validRosterDate(date) || typeof reason !== "string") return null
  if ((inAt !== undefined && !correctionStamp(inAt)) || (outAt !== undefined && !correctionStamp(outAt))) return null
  const breaks = body.breaks === undefined ? undefined : parsePostedBreaks(body.breaks)
  if (breaks === null || (inAt === undefined && outAt === undefined && !breaks)) return null
  if (overtimeCaseId !== undefined && (!approvalCaseId(overtimeCaseId) || breaks)) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const trimmed = trimCorrectionReason(reason)
  if (!trimmed || Array.from(trimmed).length > correctionReasonLimit) return null
  return {
    action: "correctionSubmit", date, ...(overtimeCaseId !== undefined && { overtimeCaseId }),
    ...(inAt !== undefined && { inAt }), ...(outAt !== undefined && { outAt }), ...(breaks && { breaks }),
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
