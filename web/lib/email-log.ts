import type { DispatchSummary } from "./email-dispatch"
import type { EmailItem } from "./email-notifications"

// 發信紀錄: what hr.admin_email_log answers and how the page words it.

export type EmailLogStatus = "all" | "sent" | "failed"
export const emailLogStatuses: readonly { value: EmailLogStatus; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "sent", label: "已寄出" },
  { value: "failed", label: "失敗" },
]
export const messageStatusLabels = { sending: "寄送中", sent: "已寄出", failed: "失敗" } as const

export type EmailLogPerson = { employeeNo: string; name: string }
export type EmailLogRun = {
  runId: string
  trigger: "schedule" | "manual"
  operator: EmailLogPerson | null
  startedAt: string
  finishedAt: string | null
  found: number
  sent: number
  failed: number
  noEmail: number
  failure: string | null
}
export type EmailLogMessage = {
  messageId: string
  runId: string
  status: keyof typeof messageStatusLabels
  createdAt: string
  sentAt: string | null
  address: string
  subject: string | null
  error: string | null
  /** Tries so far of the items still linked to the message; none when they moved on to a later message. */
  attempts: number | null
  items: EmailItem[]
  recipient: { employeeId: number; employeeNo: string; name: string; unit: string | null }
}
export type EmailLogMissing = { employeeId: number; employeeNo: string; name: string; unit: string | null; items: number }
export type EmailLogPage = { messages: EmailLogMessage[]; nextCursor: string | null }
export type EmailLog = EmailLogPage & {
  checkedAt: string
  today: { sent: number; failed: number }
  runs: EmailLogRun[]
  missing: EmailLogMissing[]
}
export type EmailLogError = { status: number; error: string }
export type EmailLogResult = EmailLog | EmailLogError
export type EmailLogPageResult = EmailLogPage | EmailLogError
export type EmailCheckResult = DispatchSummary | EmailLogError

/** `log` reloads everything, `messages` reads a page of messages, `check` is 立即檢查. */
export type EmailLogRequest = { action: "log" | "messages"; status: EmailLogStatus; before: string | null } | { action: "check" }

const isStatus = (value: unknown): value is EmailLogStatus => emailLogStatuses.some((status) => status.value === value)

export function parseEmailLogRequest(value: unknown): EmailLogRequest | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.action === "check") return { action: "check" }
  if (body.action !== "log" && body.action !== "messages") return null
  if (!isStatus(body.status)) return null
  const before = body.before ?? null
  if (before !== null && (typeof before !== "string" || !/^[0-9]{1,18}$/.test(before))) return null
  return { action: body.action, status: body.status, before }
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

/** A moment in Taipei, as 2026/12/18 11:05. */
export function emailLogTime(value: string) {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}

export function runMethod(run: EmailLogRun) {
  return run.trigger === "manual" ? `立即檢查${run.operator ? ` · ${run.operator.name}` : ""}` : "排程"
}

const counts = (found: number, sent: number, failed: number) => `找到 ${found} 件、寄出 ${sent} 封、失敗 ${failed} 封`

export function runOutcome(run: EmailLogRun) {
  if (run.failure) return run.failure
  if (!run.finishedAt) return "檢查中"
  return counts(run.found, run.sent, run.failed)
}

export function checkOutcome(summary: DispatchSummary) {
  return summary.failure ?? counts(summary.found, summary.sent, summary.failed)
}

/** How many times the message's items were tried, and whether the next check tries again; null for a first try. */
export function retryText(message: EmailLogMessage) {
  if (!message.items.length) return message.status === "failed" ? "信中事項已在之後的信件重寄" : null
  const attempts = message.attempts ?? 0
  switch (message.status) {
    case "sent": return attempts ? `重試 ${attempts} 次後寄出` : null
    case "sending": return attempts ? `第 ${attempts} 次重試` : null
    case "failed": return attempts >= 3 ? `已失敗 ${attempts} 次，不再重寄` : `第 ${attempts} 次失敗，事項仍在等待時下次檢查會再寄`
  }
}
