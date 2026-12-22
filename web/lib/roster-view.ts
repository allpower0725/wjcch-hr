import { longLeaveLabel, type LongLeave } from "./long-leave"
import type { ApprovalMemberStatus } from "./roster-approval"
import { rangeLabel, segmentRanges, type RosterDays, type RosterView } from "./roster-calendar"
import type { RosterPerson } from "./roster-db"
import type { RosterDay, RosterEntry } from "./roster-draft"

export type RosterViewPerson = Pick<RosterPerson, "employeeId" | "name" | "jobTitle">
/** longLeaves: approved 長假 in the month and the week either side of it, without the type. */
export type RosterUnitView = { people: RosterViewPerson[]; days: RosterDay[]; longLeaves?: LongLeave[] }

// Own days come from the editable draft, which keeps notes and the latest saves; colleagues come from the unit view.
export function mergeUnitDays(own: RosterDay[], unit: RosterDay[] | undefined, editable: number[]) {
  if (!unit) return own
  return own.concat(unit.filter((day) => !editable.includes(day.employeeId)))
}

/**
 * The month while the person's roster still has to be sent, the week once it is sent or cannot be read, unless the
 * address asks for one. Links from before the two calendars merged say `view=edit`, which asks for neither.
 */
export function initialRosterView(asked: unknown, status: ApprovalMemberStatus | undefined): RosterView {
  if (asked === "month" || asked === "week") return asked
  return status === "draft" || status === "returned" ? "month" : "week"
}

/** Whose roster the page opens on: the person asked for, else the viewer, else the first one listed. */
export function openingPerson(people: { employeeId: number }[], viewerId: number, asked?: number) {
  const listed = (id: number | undefined) => people.find((person) => person.employeeId === id)
  return (listed(asked) ?? listed(viewerId) ?? people[0])?.employeeId
}

const shiftBadges: Record<string, string> = { R: "休", AL: "特", L: "假", OFF: "休", X: "自" }

/** A shift in one or two characters for a date cell; a blank day shows 「＋」 only where it can be filled in. */
export function shiftBadge(entry: Pick<RosterEntry, "code"> | undefined, editable: boolean) {
  if (!entry) return editable ? "＋" : ""
  return shiftBadges[entry.code] ?? entry.code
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
