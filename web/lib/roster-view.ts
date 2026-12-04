import type { ApprovalMemberStatus } from "./roster-approval"
import type { RosterPerson } from "./roster-db"
import type { RosterDay } from "./roster-draft"

export type RosterViewPerson = Pick<RosterPerson, "employeeId" | "name" | "jobTitle">
export type RosterUnitView = { people: RosterViewPerson[]; days: RosterDay[] }
export type RosterPeopleScope = "self" | "unit"

// Own days come from the editable draft, which keeps notes and the latest saves; colleagues come from the unit view.
export function mergeUnitDays(own: RosterDay[], unit: RosterDay[] | undefined, editable: number[]) {
  if (!unit) return own
  return own.concat(unit.filter((day) => !editable.includes(day.employeeId)))
}

export function effectiveDays(days: RosterDay[], onlyEffective: boolean) {
  return onlyEffective ? days.filter((day) => day.effective === true) : days
}

export const rosterEffectLabel = (day: Pick<RosterDay, "effective">) => day.effective === true ? "已生效" : "尚未生效"

const memberStatusLabels: Record<ApprovalMemberStatus, string> = {
  draft: "未送出", submitted: "已送出・尚未生效", returned: "已退回", effective: "已生效",
}

export const rosterMemberStatusLabel = (status: ApprovalMemberStatus) => memberStatusLabels[status]
