/** What the database decided about one end of a shift. */
export type EndpointState = "ok" | "late" | "early" | "pending" | "syncing" | "missing" | "no_account" | "review"
export type AttendanceEndpoint = { state: EndpointState; at?: string; minutes?: number }

/** upcoming: before the start; open: until two hours after the end; syncing: a device has not reported since. */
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
}

export type PunchRole = "in" | "out" | "review" | "extra"
export type AttendancePunch = { at: string; role: PunchRole }
export type AttendanceDay = { date: string; shift?: AttendanceShift; punches: AttendancePunch[] }

export type MyAttendance = {
  month: string
  today: string
  firstMonth: string
  hasAccount: boolean
  exempt: boolean
  syncedAt: string | null
  days: AttendanceDay[]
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
  no_account: "未設定打卡帳號", review: "待查",
}

/** 遲到 12 分鐘, 缺卡, 準時 … */
export function endpointLabel(endpoint: AttendanceEndpoint) {
  const text = endpointText[endpoint.state]
  return endpoint.minutes ? `${text} ${endpoint.minutes} 分鐘` : text
}

export function endpointTone(endpoint: AttendanceEndpoint): Tone {
  switch (endpoint.state) {
    case "ok": return "ok"
    case "late": case "early": case "missing": case "review": return "issue"
    case "syncing": case "no_account": return "notice"
    case "pending": return "neutral"
  }
}

export type DayIssue = "review" | "late" | "early" | "missing_in" | "missing_out"

/** Problems a day still has: late or early arrival, missing punches, or a single punch left for review. */
export function dayIssues(day: AttendanceDay): DayIssue[] {
  const shift = day.shift
  if (!shift?.in || !shift.out) return []
  if (shift.in.state === "review") return ["review"]
  const issues: DayIssue[] = []
  if (shift.in.state === "late") issues.push("late")
  if (shift.in.state === "missing") issues.push("missing_in")
  if (shift.out.state === "early") issues.push("early")
  if (shift.out.state === "missing") issues.push("missing_out")
  return issues
}

export const hasIssue = (day: AttendanceDay) => dayIssues(day).length > 0

/** The badges shown beside a day: its problems, otherwise where the shift stands. */
export function dayBadges(day: AttendanceDay, exempt: boolean): DayBadge[] {
  const shift = day.shift
  if (!shift) return [{ label: "尚未排班", tone: "neutral" }]
  if (shift.kind === "off") return [{ label: "休假", tone: "neutral" }]
  if (exempt) return [{ label: "免打卡", tone: "neutral" }]
  if (!shift.in || !shift.out) return [{ label: "未設定時段", tone: "neutral" }]
  const issues = dayIssues(day)
  if (issues.length) {
    const labels: Record<DayIssue, string> = {
      review: "待查", late: `遲到 ${shift.in.minutes} 分鐘`, early: `早退 ${shift.out.minutes} 分鐘`,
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

/** The month's counts: scheduled work shifts so far and each kind of problem. */
export function summarize(days: AttendanceDay[]) {
  const counts = { shifts: 0, late: 0, early: 0, missing: 0, review: 0 }
  for (const day of days) {
    if (day.shift?.kind === "work") counts.shifts += 1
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
