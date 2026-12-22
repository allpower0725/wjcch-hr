import { leaveTypeLabels, type LeaveType } from "./leave-request"
import type { RosterDays } from "./roster-calendar"

/**
 * Approved 長假 of one person, cut to the dates asked for, both days included. The type is there only for the person and
 * whoever manages their roster or attendance.
 */
export type LongLeave = { employeeId: number; first: string; last: string; type?: LeaveType }

export const longLeaveOn = (leaves: LongLeave[] | undefined, employeeId: number | undefined, date: string) =>
  leaves?.find((leave) => leave.employeeId === employeeId && leave.first <= date && date <= leave.last)

/** 長假（產假）, or 長假 when the type is not the viewer's to know. */
export const longLeaveLabel = (leave: LongLeave) => leave.type ? `長假（${leaveTypeLabels[leave.type]}）` : "長假"

/** The 長假 known with their types, and the unit's for everyone else. */
export function mergeLongLeaves(known: LongLeave[], unit: LongLeave[] | undefined) {
  const people = new Set(known.map((leave) => leave.employeeId))
  return known.concat((unit ?? []).filter((leave) => !people.has(leave.employeeId)))
}

/** The rosters without the shifts 長假 takes, for who is working and when; days off stay. */
export function workedDays(days: RosterDays, leaves: LongLeave[] | undefined): RosterDays {
  if (!leaves?.length) return days
  return new Map([...days].map(([employeeId, entries]) => [employeeId, new Map([...entries].filter(([date, entry]) =>
    entry.kind !== "work" || !longLeaveOn(leaves, employeeId, date)))]))
}
