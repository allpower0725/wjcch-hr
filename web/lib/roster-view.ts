import { longLeaveLabel, type LongLeave } from "./long-leave"
import type { ApprovalMemberStatus } from "./roster-approval"
import { rangeLabel, segmentRanges, type RosterDays } from "./roster-calendar"
import type { RosterPerson } from "./roster-db"
import type { RosterDay } from "./roster-draft"

export type RosterViewPerson = Pick<RosterPerson, "employeeId" | "name" | "jobTitle">
/** longLeaves: approved 長假 in the month and the week either side of it, without the type. */
export type RosterUnitView = { people: RosterViewPerson[]; days: RosterDay[]; longLeaves?: LongLeave[] }

// Own days come from the editable draft, which keeps notes and the latest saves; colleagues come from the unit view.
export function mergeUnitDays(own: RosterDay[], unit: RosterDay[] | undefined, editable: number[]) {
  if (!unit) return own
  return own.concat(unit.filter((day) => !editable.includes(day.employeeId)))
}

export function effectiveDays(days: RosterDay[], onlyEffective: boolean) {
  return onlyEffective ? days.filter((day) => day.effective === true) : days
}

/** The viewer first, everyone else in their order, so the viewer's own shifts lead each day's tracks and lists. */
export function ownFirst<T extends { employeeId: number }>(people: T[], viewerId: number | undefined) {
  return [...people].sort((first, second) => Number(second.employeeId === viewerId) - Number(first.employeeId === viewerId))
}

/** How many of the people work that day; days off and blank days do not count. */
export function workingCount(people: { employeeId: number }[], days: RosterDays, date: string) {
  return people.filter((person) => days.get(person.employeeId)?.get(date)?.kind === "work").length
}

/** The viewer's own day as a date cell reads it aloud. */
export function ownDayLabel(day: RosterDay | undefined, showEffect: boolean, longLeave?: LongLeave) {
  if (longLeave) return `我${longLeaveLabel(longLeave)}`
  if (day?.kind !== "work") return "我休假"
  return `我上班 ${segmentRanges(day.segments).map(rangeLabel).join("、")}${showEffect && day.effective !== true ? "（尚未生效）" : ""}`
}

export const rosterEffectLabel = (day: Pick<RosterDay, "effective">) => day.effective === true ? "已生效" : "尚未生效"

const memberStatusLabels: Record<ApprovalMemberStatus, string> = {
  draft: "未送出", submitted: "已送出・尚未生效", returned: "已退回", effective: "已生效",
  leave: "整月長假",
}

export const rosterMemberStatusLabel = (status: ApprovalMemberStatus) => memberStatusLabels[status]
