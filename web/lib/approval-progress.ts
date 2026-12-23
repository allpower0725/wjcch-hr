import { dayLabel, monthLabel, type Tone } from "./attendance"
import { applicationPeriod } from "./leave-cancellation"
import type { LeaveSummary } from "./leave-request"
import { overtimeDate, overtimePeriod, overtimeTimes } from "./overtime"
import { profileSectionLabels, type ProfileSection } from "./profile-change"
import { applicationTitle } from "./shift-swap"

// 簽核進度更新: where the requests a person sent stand since they last opened the page of the card. hr.approval_updates
// makes them for the home page, the pages and the hourly email alike.

/** The cards whose page lists progress. */
export const progressCards = ["corrections", "leave", "overtime", "roster", "profile", "approvals"] as const
export type ProgressCard = (typeof progressCards)[number]
export const isProgressCard = (value: unknown): value is ProgressCard => progressCards.some((card) => card === value)

export type ProgressState = "confirmed" | "declined" | "progress" | "approved" | "returned" | "rejected" | "sent" | "effective"

/** What was asked, by the kind of request, as the cards of 主管簽核 name it. */
type ProgressDetails = {
  punch_correction: { date: string }
  overtime_correction: { overtime: { startsAt: string; endsAt: string } }
  leave: LeaveSummary
  shift_swap: LeaveSummary
  leave_cancel: LeaveSummary
  overtime: { startsAt: string; endsAt: string }
  profile_change: { section: ProfileSection }
  roster_member: { month: string; unitId: number }
  roster_unit: { month: string; units: string[] }
}
export type ProgressOf = keyof ProgressDetails

export type ProgressUpdate = {
  [K in ProgressOf]: {
    kind: "update"
    key: string
    of: K
    page: ProgressCard
    caseId: string | null
    path: string
    state: ProgressState
    at: string
    /** How many steps have approved, while more are to come. */
    step: number | null
    /** Who decides next. */
    next: string | null
    reason: string | null
    details: ProgressDetails[K]
  }
}[ProgressOf]

export const isProgressUpdate = (item: object): item is ProgressUpdate => "kind" in item && item.kind === "update"

/** What a request is called in a sentence: 您的加班申請已核准. */
export const progressOfLabels: Record<ProgressOf, string> = {
  punch_correction: "補打卡申請", overtime_correction: "加班補打卡申請", leave: "請假申請", shift_swap: "調班申請",
  leave_cancel: "銷假申請", overtime: "加班申請", profile_change: "個人資料修改申請", roster_member: "個人班表", roster_unit: "單位班表",
}

const states: Record<Exclude<ProgressState, "progress">, { label: string; tone: Tone }> = {
  confirmed: { label: "對方已同意", tone: "ok" },
  declined: { label: "對方不同意", tone: "issue" },
  approved: { label: "已核准", tone: "ok" },
  returned: { label: "已退回", tone: "issue" },
  rejected: { label: "已駁回", tone: "issue" },
  sent: { label: "主管已送出", tone: "notice" },
  effective: { label: "已生效", tone: "ok" },
}

/** 已核准, or 第 1 關已核准 while more steps are to come. */
export function progressStatus({ state, step }: Pick<ProgressUpdate, "state" | "step">): { label: string; tone: Tone } {
  return state === "progress" ? { label: `第 ${step ?? 1} 關已核准`, tone: "ok" } : states[state]
}

/** What the reason of an update explains; the others have none. */
export const progressReasonLabel = (state: ProgressState) =>
  state === "rejected" ? "駁回原因" : state === "declined" ? "不同意的原因" : "退回原因"

/** The request an update is about, and its period when the title does not have it. */
export function progressTitle(update: ProgressUpdate): { title: string; period: string } {
  switch (update.of) {
    case "punch_correction": return { title: `${dayLabel(update.details.date)}補打卡`, period: "" }
    case "overtime_correction": {
      const { startsAt, endsAt } = update.details.overtime
      return { title: `${dayLabel(overtimeDate(startsAt))}加班補打卡`, period: overtimeTimes(startsAt, endsAt).trim() }
    }
    case "overtime": return { title: `${overtimePeriod(update.details.startsAt, update.details.endsAt)} 加班`, period: "" }
    case "leave": case "shift_swap": case "leave_cancel":
      return { title: applicationTitle(update.details), period: applicationPeriod(update.details) }
    case "profile_change": return { title: `${profileSectionLabels[update.details.section]}修改申請`, period: "" }
    case "roster_member": return { title: `${monthLabel(update.details.month)}班表`, period: "" }
    case "roster_unit": return { title: `${monthLabel(update.details.month)}單位班表`, period: update.details.units.join("、") }
  }
}

/** The request or roster an update is about: a later update of the same one takes its place. */
const subjectOf = (update: ProgressUpdate) => update.of === "roster_member"
  ? `${update.of}/${update.details.unitId}/${update.details.month}` : `${update.of}/${update.caseId}`

/**
 * The updates to show while a page stays open: opening it already counts them as seen, so its other months answer
 * without them. A later update of the same request takes the place of the one before; the newest come first. The same
 * list comes back when nothing is new.
 */
export function keepProgress(kept: ProgressUpdate[], fresh: ProgressUpdate[]): ProgressUpdate[] {
  const known = new Set(kept.map((item) => item.key))
  if (fresh.every((item) => known.has(item.key))) return kept
  const merged = new Map([...kept, ...fresh].map((item) => [subjectOf(item), item]))
  return [...merged.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}
