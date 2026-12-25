import { dayLabel, monthLabel } from "./attendance"
import type { CalendarKind } from "./hospital-calendar"
import { applicationPeriod } from "./leave-cancellation"
import type { LeaveSummary } from "./leave-request"
import type { Compensation } from "./overtime"
import type { ProfileSection } from "./profile-change"
import { applicationTitle } from "./shift-swap"

// 待處理事項: what the pages behind the home page cards list at the top, each thing the card's 關注標籤 counts with why it
// is there. hr.home_attention_items makes both the counts and these lists. The progress of what the person sent, which it
// lists after them, is in approval-progress.ts.

/**
 * A shift, or approved overtime, of 補打卡 with a punch missing or a correction returned. The page lists them by month, so
 * it only counts these.
 */
export type CorrectionAttention = { date: string; overtime?: { startsAt: string; endsAt: string } }

/** A request of 請假/調班 returned to the applicant that can still be sent again. */
export type ReturnedLeave = LeaveSummary & { caseId: string; reason: string | null
  /** A colleague did not agree, rather than a manager returning it. */
  declined?: boolean }
/** Also what a colleague asks this person to agree to, which the page has in full as a SwapConfirmation. */
export type LeaveAttention = { kind: "confirm"; caseId: string } | ReturnedLeave

/** Overtime returned to the applicant that can still be sent again. */
export type OvertimeAttention = {
  caseId: string
  startsAt: string
  endsAt: string
  minutes: number
  compensation: Compensation
  reason: string | null
}

/** The person's own roster of a month: not sent yet, or returned. */
export type RosterAttention = {
  month: string
  unitId: number
  employeeId: number
  status: "draft" | "returned"
  reason: string | null
}

export type ProfileAttention = { section: ProfileSection; caseId: string; reason: string | null }

/** An entry of 全院行事曆 someone else added or changed since the viewer last opened it. */
export type CalendarUpdate = {
  entryId: string
  kind: CalendarKind
  title: string
  startDate: string
  endDate: string
  change: "added" | "changed"
}

export type AttentionItems = {
  corrections: CorrectionAttention
  leave: LeaveAttention
  overtime: OvertimeAttention
  roster: RosterAttention
  profile: ProfileAttention
  calendar: CalendarUpdate
}
export type AttentionCard = keyof AttentionItems

/** How many are listed before the rest fold away. */
export const attentionShown = 5

/** What waits first, and what is behind 顯示其餘; one left over is listed rather than folded on its own. */
export function splitAttention<T>(items: T[]): [shown: T[], folded: T[]] {
  return items.length <= attentionShown + 1 ? [items, []] : [items.slice(0, attentionShown), items.slice(attentionShown)]
}

/** How many shifts and overtime of 補打卡 wait in a month (YYYY-MM). */
export const correctionsWaiting = (items: CorrectionAttention[], month: string) =>
  items.filter((item) => item.date.startsWith(`${month}-`)).length

export const returnedLeaves = (items: LeaveAttention[]) =>
  items.filter((item): item is ReturnedLeave => item.kind !== "confirm")

export const returnedLeaveText = (item: ReturnedLeave) => ({ title: applicationTitle(item), period: applicationPeriod(item) })

export function rosterAttention({ month, status }: RosterAttention) {
  return {
    title: `${monthLabel(month)}班表`,
    status: status === "returned" ? "已退回" : "尚未送出",
  }
}

export const calendarChangeLabels: Record<CalendarUpdate["change"], string> = { added: "新增", changed: "修改" }

/** 2027 年 2 月 4 日（四）, or both ends, naming the second year only when it differs. */
export function updateDates({ startDate, endDate }: Pick<CalendarUpdate, "startDate" | "endDate">) {
  const [start, end] = [startDate, endDate].map((date) => ({ year: `${date.slice(0, 4)} 年 `, day: dayLabel(date) }))
  if (startDate === endDate) return start.year + start.day
  return `${start.year}${start.day} – ${start.year === end.year ? "" : end.year}${end.day}`
}

/**
 * The updates to show while the calendar stays open: opening it already counts them as seen, so later months answer
 * without them. What the server lists now replaces an earlier version of the same entry. The same list comes back when
 * nothing is new.
 */
export function keepUpdates(kept: CalendarUpdate[], fresh: CalendarUpdate[]): CalendarUpdate[] {
  if (!fresh.length) return kept
  const known = new Map(kept.map((item) => [item.entryId, item]))
  const same = (a: CalendarUpdate | undefined, b: CalendarUpdate) =>
    a?.title === b.title && a.startDate === b.startDate && a.endDate === b.endDate && a.change === b.change && a.kind === b.kind
  if (fresh.every((item) => same(known.get(item.entryId), item))) return kept
  for (const item of fresh) known.set(item.entryId, item)
  return [...known.values()].sort((a, b) =>
    a.startDate.localeCompare(b.startDate) || Number(a.entryId) - Number(b.entryId))
}
