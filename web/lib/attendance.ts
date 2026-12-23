import { formatLeaveHours, leaveTypeLabels, type LeaveType } from "./leave-request"
import { longLeaveLabel, longLeaveOn, type LongLeave } from "./long-leave"
import { cameEarly, leftOnTime, leftOnTimeText, overtimeDate, overtimeLast, overtimeLastText, overtimeWindow, type Compensation, type OvertimeResult } from "./overtime"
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

/**
 * A break of 3 hours or more inside the shift, with the clock-out before it and the clock-in after it. phase: where the part
 * of the shift before it stands. An end taken by leave is left out.
 */
export type ShiftBreak = {
  no: number
  start: string
  end: string
  phase?: ShiftPhase
  out?: AttendanceEndpoint
  in?: AttendanceEndpoint
}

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
  breaks?: ShiftBreak[]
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
/**
 * longLeave: approved 長假 over a day without a work shift; a work shift carries it as its leave, and longLeaveShift says it
 * lies within 長假.
 */
export type AttendanceDay = { date: string; shift?: AttendanceShift; punches: AttendancePunch[]; longLeave?: LongLeave
  longLeaveShift?: boolean }

/** Overtime being approved, or approved with what it comes to; date is the day it counts towards. */
export type AttendanceOvertime = {
  caseId: string
  date: string
  startsAt: string
  endsAt: string
  minutes: number
  compensation: Compensation
  status: "submitted" | "approved"
  result: OvertimeResult | null
}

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
  overtime?: AttendanceOvertime[]
}

/** The month's days with 長假 marked on those without a work shift, adding the days that had nothing to show. */
export function withLongLeaves(days: AttendanceDay[], leaves: LongLeave[] | undefined): AttendanceDay[] {
  if (!leaves?.length) return days
  const byDate = new Map(days.map((day) => [day.date, day]))
  for (const leave of leaves) {
    for (let date = leave.first; date <= leave.last; date = offsetDate(date, 1)) {
      const day = byDate.get(date) ?? { date, punches: [] }
      byDate.set(date, day.shift?.kind === "work" ? { ...day, longLeaveShift: true }
        : { ...day, longLeave: longLeaveOn(leaves, leave.employeeId, date) })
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

/** An end of a shift: its clock-in and clock-out, and out1 and in1 around its first break, out2 and in2 around the next. */
export type PointKey = "in" | "out" | `in${number}` | `out${number}`

export const pointSide = (key: PointKey) => key.startsWith("in") ? "in" : "out"

/** 上班, 下班, or 12:00 下班 and 次日 03:00 上班 around a break, by when it starts and ends on the roster. */
export function pointLabel(key: PointKey, shift: Pick<AttendanceShift, "breaks">, workDate: string) {
  const side = pointSide(key)
  const name = side === "in" ? "上班" : "下班"
  const item = shift.breaks?.find((entry) => `${side}${entry.no}` === key)
  return item ? `${clock(side === "in" ? item.end : item.start, workDate)} ${name}` : name
}

/** 缺上班卡, 缺 12:00 下班卡 */
function missingLabel(key: PointKey, shift: Pick<AttendanceShift, "breaks">, workDate: string) {
  const label = pointLabel(key, shift, workDate)
  return `缺${label.includes(" ") ? " " : ""}${label}卡`
}

/** phase: where the part of the shift the end belongs to stands, for a clock-out. */
export type ShiftPoint = { key: PointKey; side: "in" | "out"; label: string; point: AttendanceEndpoint; phase?: ShiftPhase }

/** Every end the shift is judged by, in order of time; none without a clock-in and a clock-out. */
export function shiftPoints(shift: AttendanceShift, workDate: string): ShiftPoint[] {
  if (!shift.in || !shift.out) return []
  const entry = (key: PointKey, point: AttendanceEndpoint | undefined, phase?: ShiftPhase): ShiftPoint[] =>
    point ? [{ key, side: pointSide(key), label: pointLabel(key, shift, workDate), point, phase }] : []
  return [
    ...entry("in", shift.in, shift.phase),
    ...(shift.breaks ?? []).flatMap((item) =>
      [...entry(`out${item.no}`, item.out, item.phase), ...entry(`in${item.no}`, item.in)]),
    ...entry("out", shift.out, shift.phase),
  ]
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

function dayProblems(day: AttendanceDay): (ShiftPoint & { issue: DayIssue })[] {
  const shift = day.shift
  if (!shift || onLeaveThroughout(shift)) return []
  return shiftPoints(shift, day.date).flatMap((item): (ShiftPoint & { issue: DayIssue })[] => {
    const { state } = item.point
    if (state === "missing") return [{ ...item, issue: `missing_${item.side}` }]
    return state === "late" || state === "early" ? [{ ...item, issue: state }] : []
  })
}

/**
 * Problems a day still has, one for each end: late arrival, early leave or missing punches. A shift on leave throughout has
 * none.
 */
export const dayIssues = (day: AttendanceDay): DayIssue[] => dayProblems(day).map(({ issue }) => issue)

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
  const problems = dayProblems(day)
  if (problems.length) {
    return problems.map(({ key, label, point }) => ({
      label: point.state === "missing" ? missingLabel(key, shift, day.date)
        : key === "in" || key === "out" ? endpointLabel(point) : label + endpointLabel(point),
      tone: "issue",
    }))
  }
  if (shift.in.state === "no_account") return [{ label: "未設定打卡帳號", tone: "notice" }]
  switch (shift.phase) {
    case "upcoming": return [{ label: "尚未開始", tone: "neutral" }]
    case "open": return [{ label: "進行中", tone: "neutral" }]
    case "syncing": return [{ label: "打卡資料同步中", tone: "notice" }]
    default: return [{ label: "正常", tone: "ok" }]
  }
}

/** How the calendar marks one end of a shift. */
export type CalendarMark = "ok" | "late" | "early" | "missing" | "pending" | "syncing"
export type DayMarks = { kind: "none" } | { kind: "off" } | { kind: "leave" } | { kind: "code"; code: string }
  | { kind: "shift"; marks: CalendarMark[] }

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
  const marks = shiftPoints(shift, day.date).flatMap(({ point }) => markOf[point.state] ?? [])
  return marks.length ? { kind: "shift", marks } : code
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
  return shiftSummary(shift, day.date, name, exempt) + taken
}

function shiftSummary(shift: AttendanceShift, workDate: string, name: string, exempt: boolean) {
  if (exempt) return `${name}，免打卡`
  if (!shift.in || !shift.out) return `${name}，未設定時段`
  if (shift.phase === "upcoming") return `${name}，尚未開始`
  return [name, ...shiftPoints(shift, workDate).map(({ label, point }) =>
    label + endpointLabel(point) + (point.corrected ? "（補打卡）" : ""))].join("，")
}

export type AttendanceAction = "correction" | "leave" | "overtime"

/** The times punched for a day in order, an approved 補打卡 of either end among them. */
export function dayPunches({ shift, punches }: AttendanceDay) {
  const corrected = [shift?.in, shift?.out].flatMap((end) => end?.corrected && end.at ? [end.at] : [])
  return [...punches.map((punch) => punch.at), ...corrected].sort((first, second) => Date.parse(first) - Date.parse(second))
}

const earlyFrom = (day: AttendanceDay) => cameEarly(day.shift?.segments?.[0]?.start, dayPunches(day)[0])
const pastOnTime = (day: AttendanceDay, today: string) =>
  day.date < today && day.shift?.kind === "work" && leftOnTime(day.shift.segments?.at(-1)?.end, dayPunches(day).at(-1))

/** The day 加班申請 opens on: the day itself, or the day before when its only overtime began then, before a shift from midnight. */
export function overtimeDay(day: AttendanceDay, today: string) {
  const early = pastOnTime(day, today) ? earlyFrom(day) : undefined
  return early ? overtimeDate(early) : day.date
}

/** Whether the days of a month come from an effective roster; one without says nothing of any day. */
export const isRostered = (days: AttendanceDay[]) => days.some(({ shift }) => shift)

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
 * late clock-in as soon as it shows, for other problems once the shift, or its part before a break, has closed and synced,
 * and for a day with a correction being approved, where the 補打卡 page shows the case and the other ends; never for a
 * shift on leave throughout. Leave on a work day of an effective roster from 7 days back on. Overtime on any day of one but
 * 長假, from 7 days back to the end of next month, but for a past day whose shift was neither left late nor come to early;
 * staff who need not punch ask for it afterwards. rostered: the month has an effective roster, in which a day left blank is a day off.
 */
export function dayActions(day: AttendanceDay, today: string, exempt: boolean, hasAccount: boolean,
  rostered = isRostered([day])): Record<AttendanceAction, string | null> {
  const shift = day.shift
  const correction = (() => {
    if (!shift || shift.kind === "off") return "這天沒有上班班次，不需補打卡。"
    if (exempt) return "您不需打卡，不需補打卡。"
    // Approved leave throughout leaves neither end judged, so this comes before the check for them.
    if (onLeaveThroughout(shift)) return "這班已請假，不需補打卡。"
    if (!shift.in || !shift.out) return "班次沒有時段，無法比對打卡。"
    if (!hasAccount || shift.in.state === "no_account") return "尚未設定打卡帳號，請洽系統管理者。"
    if (day.date < correctionStart(today)) return "只能申請本月與上個月的補打卡。"
    const points = shiftPoints(shift, day.date)
    if (points.some(({ point }) => point.pendingCaseId)) return null
    if (points.some(({ side, point, phase }) => !point.corrected
      && (side === "in" ? point.state === "late" || point.state === "missing"
        : phase === "closed" && (point.state === "early" || point.state === "missing")))) return null
    if (shift.phase === "upcoming") return "班次（含相連加班）結束 30 分鐘後才能申請。"
    if (shift.phase === "open") return `上班遲到可隨時申請，其他問題在${shift.breaks ? "該段" : "班次"}（含相連加班）結束 30 分鐘後申請。`
    if (shift.phase === "syncing") return "打卡資料同步中，同步完成後才能申請。"
    return points.some(({ point }) => point.corrected) ? "已核准補打卡，不需再補打卡。" : "上下班打卡都正常，不需補打卡。"
  })()
  const leave = day.longLeave ? "這天已核准長假。" : !shift ? "這天沒有已生效的班表。" : shift.kind === "off" ? "這天是休假，不需請假。"
    : day.date < leaveStart(today) ? "只能補申請 7 天內的請假。" : null
  const overtime = day.date < overtimeWindow(today) ? "只能補申請 7 天內的加班。"
    : day.longLeave || day.longLeaveShift ? "長假期間不能申請加班。"
      : !rostered ? "這個月的班表尚未生效。"
        : exempt && day.date > today ? "免打卡人員請在加班結束後申請。"
          : day.date > overtimeLast(today) ? overtimeLastText
            : exempt || !hasAccount || !pastOnTime(day, today) ? null
              : !earlyFrom(day) ? leftOnTimeText : overtimeDay(day, today) < overtimeWindow(today) ? "只能補申請 7 天內的加班。" : null
  return { correction, leave, overtime }
}

/** What the month's approved overtime comes to so far. */
export const overtimeMinutes = (items: AttendanceOvertime[] | undefined) =>
  (items ?? []).reduce((total, { result }) => total + (result?.state === "counted" ? result.minutes : 0), 0)

/** The first overtime of a day with an end 補打卡 can be asked for or is being approved for. */
export function correctableOvertime(items: AttendanceOvertime[], today: string) {
  return items.find(({ date, result }) => date >= correctionStart(today) && result
    && (result.apply.length > 0 || result.pending.in !== undefined || result.pending.out !== undefined))?.caseId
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
