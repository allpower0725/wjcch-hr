import "server-only"

import type { LeaveDay, LongLeave } from "./long-leave"
import { canUseRosterDrafts, readRosterWorkspace, type RosterMode } from "./roster-db"
import { readRosterDraft, readRosterUnitView } from "./roster-draft-db"
import type { RosterDay, RosterShiftType } from "./roster-draft"
import type { RosterViewPerson } from "./roster-view"

/** The viewer's own unit for a month as the 請假/調班 calendar shows it: its active members and their effective days. */
export type LeaveUnitCalendar = {
  unitName: string
  viewerId: number
  people: RosterViewPerson[]
  days: RosterDay[]
  /** Who is on 長假, without the type. */
  longLeaves: LongLeave[]
  /** Whose whole shift is on approved leave, and when. */
  leaveDays: LeaveDay[]
  shifts: RosterShiftType[]
}

/**
 * The unit calendar of 請假/調班, read the way 班表編輯 reads 全單位: the viewer's own unit, with colleagues' notes and
 * employee numbers left in the database. Only effective days are kept. Undefined when the viewer has no unit with a
 * roster or it cannot be read.
 */
export async function readLeaveUnitCalendar(mode: RosterMode, employeeNo: string, month: string): Promise<LeaveUnitCalendar | undefined> {
  if (!canUseRosterDrafts(mode)) return
  try {
    const workspace = await readRosterWorkspace(mode, employeeNo, null)
    const unit = workspace?.units.find((item) => item.id === workspace.selectedUnitId)
    if (!workspace || !unit) return
    const [view, draft] = await Promise.all([
      readRosterUnitView(mode, employeeNo, unit.id, month),
      readRosterDraft(mode, employeeNo, unit.id, month),
    ])
    if (!view) return
    return {
      unitName: unit.label,
      viewerId: workspace.viewerId,
      people: view.people,
      days: view.days.filter((day) => day.effective === true),
      longLeaves: view.longLeaves ?? [],
      leaveDays: view.leaveDays ?? [],
      shifts: draft?.shifts ?? [],
    }
  } catch {
    return
  }
}
