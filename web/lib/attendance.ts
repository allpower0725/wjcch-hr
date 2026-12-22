import { formatLeaveHours, leaveTypeLabels, type LeaveType } from "./leave-request"
import { longLeaveLabel, longLeaveOn, type LongLeave } from "./long-leave"
import { offsetDate } from "./roster-calendar"

/** What the database decided about one end of a shift. */
export type EndpointState = "ok" | "late" | "early" | "pending" | "syncing" | "missing" | "no_account"
/**
 * corrected: the end is an approved 補打卡 at `at`, and punchedAt the punch judged for it before, if any. pendingCaseId:
 * a 補打卡 for this end is being approved.
 */
export type AttendanceEndpoint = {
  state: EndpointState
  at?: string
  minutes?: number
  corrected?: boolean
  punchedAt?: string
  pendingCaseId?: string
}

/** upcoming: before the start; open: until 30 minutes after the end; syncing: a device has not reported since. */
export type ShiftPhase = "upcoming" | "open" | "syncing" | "closed"

export type AttendanceShift = {
  kind: "work" | "off"
  code?: string
  name?: string
  segments?: { start: string; end: string }[]
  start?: string
  end?: string
  phase?: ShiftPhase
  in?: AttendanceEndpoint
  out?: AttendanceEndpoint
  leave?: ShiftLeave
}

/**
 * 請假 meeting the shift's work segments. approved: the minutes taken, their types, and whether they cover the shift (then
 * neither end is judged). pending: the cases being approved, and whether they and the approved leave cover the shift.
 */
export type ShiftLeave = {
  approved?: { minutes: number; whole: boolean; types: LeaveType[] }
  pending?: { caseIds: string[]; whole: boolean }
}

/** Leave approved, or approved and being approved, covers the whole shift. */
export const onLeaveThroughout = (shift: AttendanceShift | undefined) =>
  Boolean(shift?.leave?.approved?.whole || shift?.leave?.pending?.whole)

/** 請假（特休、事假）: approved leave throughout, named by its types. */
function leaveName(leave: NonNullable<ShiftLeave["approved"]>) {
  return `請假（${leave.types.map((type) => leaveTypeLabels[type] ?? type).join("、")}）`
}

export type PunchRole = "in" | "out" | "extra"
export type AttendancePunch = { at: string; role: PunchRole }
/** longLeave: approved 長假 over a day without a work shift; a work shift carries it as its leave. */
export type AttendanceDay = { date: string; shift?: AttendanceShift; punches: AttendancePunch[]; longLeave?: LongLeave }

export type MyAttendance = {
  month: string
  today: string
  firstMonth: string
  /** The last month that can be opened: this month, or a later one the effective roster already reaches. */
  lastMonth: string
  hasAccount: boolean
  exempt: boolean
  syncedAt: string | null
  days: AttendanceDay[]
  /** The employee's approved 長假 in the month. */
  longLeaves?: LongLeave[]
}

/** The month's days with 長假 marked on those without a work shift, adding the days that had nothing to show. */
export function withLongLeaves(days: AttendanceDay[], leaves: LongLeave[] | undefined): AttendanceDay[] {
  if (!leaves?.length) return days
  const byDate = new Map(days.map((day) => [day.date, day]))
  for (const leave of leaves) {
    for (let date = leave.first; date <= leave.last; date = offsetDate(date, 1)) {
      const day = byDate.get(date) ?? { date, punches: [] }
      if (day.shift?.kind !== "work") byDate.set(date, { ...day, longLeave: longLeaveOn(leaves, leave.employeeId, date) })
    }
  }
  return [...byDate.values()].sort((first, second) => first.date.localeCompare(second.date))
}

export type AttendanceFailure = { status: number; error: string }
export type MyAttendanceResult = MyAttendance | AttendanceFailure

export type Tone = "ok" | "issue" | "notice" | "neutral"
export type DayBadge = { label: string; tone: Tone }

const clockFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  hourCycle: "h23",
})
const weekdays = ["日", "一", "二", "三", "四", "五", "六"]

function taipeiParts(value: string) {
  const parts = Object.fromEntries(clockFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

function dayOffset(from: string, to: string) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000)
}

/** A time in Taipei as 07:30, marked when it falls on another day than the work date. */
export function clock(value: string, workDate: string) {
  const { date, time } = taipeiParts(value)
  const offset = dayOffset(workDate, date)
  if (offset === 1) return `次日 ${time}`
  if (offset === -1) return `前一日 ${time}`
  if (offset !== 0) return `${Number(date.slice(5, 7))}/${Number(date.slice(8))} ${time}`
  return time
}

/** 12 月 9 日（三） */
export function dayLabel(date: string) {
  const weekday = weekdays[new Date(date + "T00:00:00Z").getUTCDay()]
  return `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日（${weekday}）`
}

/** 2026 年 12 月 */
export const monthLabel = (month: string) => `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`

/** The shift's scheduled times, each segment as 08:00–12:00. */
export function shiftTimes(shift: AttendanceShift, workDate: string) {
  return (shift.segments ?? []).map((segment) => `${clock(segment.start, workDate)}–${clock(segment.end, workDate)}`)
}

export function shiftName(shift: AttendanceShift) {
  return shift.name ?? shift.code ?? (shift.kind === "off" ? "休假" : "班次")
}

const endpointText: Record<EndpointState, string> = {
  ok: "準時", late: "遲到", early: "早退", pending: "尚未打卡", syncing: "打卡資料同步中", missing: "缺卡",
  no_account: "未設定打卡帳號",
}

/** 遲到 12 分鐘, 缺卡, 準時 … */
export function endpointLabel(endpoint: AttendanceEndpoint) {
  const text = endpointText[endpoint.state]
  return endpoint.minutes ? `${text} ${endpoint.minutes} 分鐘` : text
}

export function endpointTone(endpoint: AttendanceEndpoint): Tone {
  switch (endpoint.state) {
    case "ok": return "ok"
    case "late": case "early": case "missing": return "issue"
    case "syncing": case "no_account": return "notice"
    case "pending": return "neutral"
  }
}

export type DayIssue = "late" | "early" | "missing_in" | "missing_out"

/** Problems a day still has: late arrival, early leave or missing punches. A shift on leave throughout has none. */
export function dayIssues(day: AttendanceDay): DayIssue[] {
  const shift = day.shift
  if (!shift?.in || !shift.out || onLeaveThroughout(shift)) return []
  const issues: DayIssue[] = []
  if (shift.in.state === "late") issues.push("late")
  if (shift.in.state === "missing") issues.push("missing_in")
  if (shift.out.state === "early") issues.push("early")
  if (shift.out.state === "missing") issues.push("missing_out")
  return issues
}

export const hasIssue = (day: AttendanceDay) => dayIssues(day).length > 0

/**
 * The badges shown beside a day: leave throughout, or its problems, otherwise where the shift stands, then any leave
 * taken from part of it and leave being approved.
 */
export function dayBadges(day: AttendanceDay, exempt: boolean): DayBadge[] {
  const shift = day.shift
  if (day.longLeave) return [{ label: longLeaveLabel(day.longLeave), tone: "neutral" }]
  if (!shift) return [{ label: "尚未排班", tone: "neutral" }]
  if (shift.kind === "off") return [{ label: "休假", tone: "neutral" }]
  const { approved, pending } = shift.leave ?? {}
  if (approved?.whole) return [{ label: leaveName(approved), tone: "neutral" }]
  const asked: DayBadge[] = pending ? [{ label: "請假簽核中", tone: "notice" }] : []
  if (pending?.whole) return asked
  const taken: DayBadge[] = [...(approved ? [{ label: `請假 ${formatLeaveHours(approved.minutes)}`, tone: "neutral" } as const] : []), ...asked]
  return [...shiftBadges(day, exempt), ...taken]
}

function shiftBadges(day: AttendanceDay, exempt: boolean): DayBadge[] {
  const shift = day.shift!
  if (exempt) return [{ label: "免打卡", tone: "neutral" }]
  if (!shift.in || !shift.out) return [{ label: "未設定時段", tone: "neutral" }]
  const issues = dayIssues(day)
  if (issues.length) {
    const labels: Record<DayIssue, string> = {
      late: `遲到 ${shift.in.minutes} 分鐘`, early: `早退 ${shift.out.minutes} 分鐘`,
      missing_in: "缺上班卡", missing_out: "缺下班卡",
    }
    return issues.map((issue) => ({ label: labels[issue], tone: "issue" }))
  }
  if (shift.in.state === "no_account") return [{ label: "未設定打卡帳號", tone: "notice" }]
  switch (shift.phase) {
    case "upcoming": return [{ label: "尚未開始", tone: "neutral" }]
    case "open": return [{ label: "進行中", tone: "neutral" }]
    case "syncing": return [{ label: "打卡資料同步中", tone: "notice" }]
    default: return [{ label: "正常", tone: "ok" }]
  }
}

/** How the calendar marks one end of a shift; an end without a mark shows nothing. */
export type CalendarMark = "ok" | "late" | "early" | "missing" | "pending" | "syncing"
export type DayMarks = { kind: "none" } | { kind: "off" } | { kind: "leave" } | { kind: "code"; code: string }
  | { kind: "shift"; in?: CalendarMark; out?: CalendarMark }

const markOf: Partial<Record<EndpointState, CalendarMark>> = {
  ok: "ok", late: "late", early: "early", missing: "missing", pending: "pending", syncing: "syncing",
}

/**
 * What a calendar day shows: a mark for each end of a shift once it has started, otherwise its code (before it starts,
 * for staff who need not punch, or without a punch account), 休 on a day off, 假 for a shift on leave throughout
 * (approved or being approved) and for 長假, and nothing without a roster.
 */
export function dayMarks(day: AttendanceDay | undefined, exempt: boolean): DayMarks {
  const shift = day?.shift
  if (day?.longLeave) return { kind: "leave" }
  if (!shift) return { kind: "none" }
  if (shift.kind === "off") return { kind: "off" }
  if (onLeaveThroughout(shift)) return { kind: "leave" }
  const code = { kind: "code", code: shift.code ?? "班" } as const
  if (exempt || shift.phase === "upcoming" || !shift.in || !shift.out) return code
  const marks = { in: markOf[shift.in.state], out: markOf[shift.out.state] }
  return marks.in || marks.out ? { kind: "shift", ...marks } : code
}

/**
 * A day in words, for its calendar cell: A 班，上班準時，下班早退 30 分鐘, with 請假 2 小時 after it when leave takes part
 * of the shift, or 日班，請假（特休）8 小時 when it takes all of it.
 */
export function daySummary(day: AttendanceDay | undefined, exempt: boolean) {
  const shift = day?.shift
  const punches = day?.punches.length ?? 0
  if (day?.longLeave) return longLeaveLabel(day.longLeave) + (punches ? `，打卡 ${punches} 筆` : "")
  if (!shift) return punches ? `尚未排班，打卡 ${punches} 筆` : "尚未排班"
  const name = shiftName(shift)
  if (shift.kind === "off") return name === "休假" ? name : `${name}，休假`
  const { approved, pending } = shift.leave ?? {}
  if (approved?.whole) return `${name}，${leaveName(approved)}${formatLeaveHours(approved.minutes)}`
  if (pending?.whole) return `${name}，請假簽核中`
  const taken = (approved ? `，請假 ${formatLeaveHours(approved.minutes)}` : "") + (pending ? "，請假簽核中" : "")
  return shiftSummary(shift, name, exempt) + taken
}

function shiftSummary(shift: AttendanceShift, name: string, exempt: boolean) {
  if (exempt) return `${name}，免打卡`
  if (!shift.in || !shift.out) return `${name}，未設定時段`
  if (shift.phase === "upcoming") return `${name}，尚未開始`
  const said = (point: AttendanceEndpoint) => endpointLabel(point) + (point.corrected ? "（補打卡）" : "")
  return `${name}，上班${said(shift.in)}，下班${said(shift.out)}`
}

export type AttendanceAction = "correction" | "leave"

/** The first day 補打卡 accepts: the first of last month. */
function correctionStart(today: string) {
  const month = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1))
  return month.toISOString().slice(0, 10)
}

/** The first day 請假 accepts: 7 days before today. */
function leaveStart(today: string) {
  const day = new Date(`${today}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - 7)
  return day.toISOString().slice(0, 10)
}

/**
 * Why each request cannot be made for a day, or null when it can. A punch correction: within this and last month, for a
 * late clock-in as soon as it shows, for other problems once the shift has closed and synced, and for a day with a
 * correction being approved, where the 補打卡 page shows the case and the other end; never for a shift on leave
 * throughout. Leave on a work day of an effective roster from 7 days back on.
 */
export function dayActions(day: AttendanceDay, today: string, exempt: boolean, hasAccount: boolean):
  Record<AttendanceAction, string | null> {
  const shift = day.shift
  const correction = (() => {
    if (!shift || shift.kind === "off") return "這天沒有上班班次，不需補打卡。"
    if (exempt) return "您不需打卡，不需補打卡。"
    // Approved leave throughout leaves neither end judged, so this comes before the check for them.
    if (onLeaveThroughout(shift)) return "這班已請假，不需補打卡。"
    if (!shift.in || !shift.out) return "班次沒有時段，無法比對打卡。"
    if (!hasAccount || shift.in.state === "no_account") return "尚未設定打卡帳號，請洽系統管理者。"
    if (day.date < correctionStart(today)) return "只能申請本月與上個月的補打卡。"
    const { in: clockIn, out: clockOut } = shift
    if (clockIn.pendingCaseId || clockOut.pendingCaseId) return null
    if (!clockIn.corrected && (clockIn.state === "late" || clockIn.state === "missing")) return null
    if (shift.phase === "upcoming") return "班次結束 30 分鐘後才能申請。"
    if (shift.phase === "open") return "上班遲到可隨時申請，其他問題在班次結束 30 分鐘後申請。"
    if (shift.phase === "syncing") return "打卡資料同步中，同步完成後才能申請。"
    if (!clockOut.corrected && (clockOut.state === "early" || clockOut.state === "missing")) return null
    return clockIn.corrected || clockOut.corrected ? "已核准補打卡，不需再補打卡。" : "上下班打卡都正常，不需補打卡。"
  })()
  const leave = day.longLeave ? "這天已核准長假。" : !shift ? "這天沒有已生效的班表。" : shift.kind === "off" ? "這天是休假，不需請假。"
    : day.date < leaveStart(today) ? "只能補申請 7 天內的請假。" : null
  return { correction, leave }
}

/** The last day of a month: 2026-02 → 2026-02-28. */
export function monthEnd(month: string) {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()
  return `${month}-${String(last).padStart(2, "0")}`
}

/** The day picked when a month opens: today in this month, the last day of a past month, else the first day. */
export function initialAttendanceDate(month: string, today: string) {
  if (today.startsWith(month)) return today
  return month > today.slice(0, 7) ? `${month}-01` : monthEnd(month)
}

/** The month's counts: work shifts not taken off by approved leave, each kind of problem, and the approved leave. */
export function summarize(days: AttendanceDay[]) {
  const counts = { shifts: 0, late: 0, early: 0, missing: 0, leaveMinutes: 0 }
  for (const day of days) {
    const approved = day.shift?.leave?.approved
    counts.leaveMinutes += approved?.minutes ?? 0
    if (day.shift?.kind === "work" && !approved?.whole) counts.shifts += 1
    for (const issue of dayIssues(day)) {
      if (issue === "missing_in" || issue === "missing_out") counts.missing += 1
      else counts[issue] += 1
    }
  }
  return counts
}

/** A month as YYYY-MM between 2000-01 and 9999-12. */
export function validAttendanceMonth(value: unknown): value is string {
  return typeof value === "string" && /^(?:[2-9][0-9]{3})-(?:0[1-9]|1[0-2])$/.test(value)
}
