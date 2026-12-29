import { leaveTypeLabels, type LeaveType } from "./leave-request"
import type { RosterDays } from "./roster-calendar"
import type { RosterDay } from "./roster-draft"

/**
 * Approved 長假 of one person, cut to the dates asked for, both days included. The type is there only for the person and
 * whoever manages their roster or attendance.
 */
export type LongLeave = { employeeId: number; first: string; last: string; type?: LeaveType }

/** A day whose whole effective shift is on approved leave. Its kind is nobody else's to know: it reads 休假. */
export type LeaveDay = { employeeId: number; date: string }
export const leaveDayLabel = "休假"

/** Whether the person is off on leave for all of this shift; a day not in force yet is not what the leave was for. */
export const onLeaveDay = (leaveDays: LeaveDay[] | undefined, day: RosterDay | undefined) =>
  day?.kind === "work" && day.effective === true
  && Boolean(leaveDays?.some((leave) => leave.employeeId === day.employeeId && leave.date === day.date))

export const longLeaveOn = (leaves: LongLeave[] | undefined, employeeId: number | undefined, date: string) =>
  leaves?.find((leave) => leave.employeeId === employeeId && leave.first <= date && date <= leave.last)

/** Whether approved leave takes the person's whole shift of the date, on a sheet that lists such days. */
export const wholeLeaveOn = (leaveDays: LeaveDay[], employeeId: number, date: string) =>
  leaveDays.some((leave) => leave.employeeId === employeeId && leave.date === date)

/** 長假（產假）, or 長假 when the type is not the viewer's to know. */
export const longLeaveLabel = (leave: LongLeave) => leave.type ? `長假（${leaveTypeLabels[leave.type]}）` : "長假"

/** The 長假 known with their types, and the unit's for everyone else. */
export function mergeLongLeaves(known: LongLeave[], unit: LongLeave[] | undefined) {
  const people = new Set(known.map((leave) => leave.employeeId))
  return known.concat((unit ?? []).filter((leave) => !people.has(leave.employeeId)))
}

/** The rosters without the shifts 長假 or leave of the whole shift takes, for who is working and when; days off stay. */
export function workedDays(days: RosterDays, leaves: LongLeave[] | undefined, leaveDays?: LeaveDay[]): RosterDays {
  if (!leaves?.length && !leaveDays?.length) return days
  return new Map([...days].map(([employeeId, entries]) => [employeeId, new Map([...entries].filter(([date, entry]) =>
    entry.kind !== "work" || !longLeaveOn(leaves, employeeId, date) && !onLeaveDay(leaveDays, entry)))]))
}
