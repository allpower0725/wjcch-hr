import type { RosterDay } from "./roster-draft"

/** The days off the shift dialog plans: 一般休假 and 預約休 are only counted, 特休假 and 補休假 take 8 hours of the person's own hours each. */
export const plainDayOff = "R"
/** 預約休: a day off the person asked for, counted with 一般休假 and taken from no hours. */
export const requestedDayOff = "RQ"
export const isPlainDayOff = (code: string) => code === plainDayOff || code === requestedDayOff
const leaveDaysOff = { AL: { hours: "特休", day: "特休假" }, CL: { hours: "補休", day: "補休假" } }
export type LeaveDayOff = keyof typeof leaveDaysOff
export const isLeaveDayOff = (code: string | undefined): code is LeaveDayOff => code !== undefined && Object.hasOwn(leaveDaysOff, code)
const leaveDayMinutes = 480

/** The person's 特休 as the database reports it with the roster; without an opening balance there is none to plan. */
export type AnnualPlan = { set: false } | { set: true; availableMinutes: number }
/** Their 補休, which needs no opening balance. */
export type CompPlan = { availableMinutes: number }
/** What the chosen dates can take: the hours free for them, and how many of them are planned with those hours already. */
export type LeaveRoom = { minutes: number; kept: number }

const daysOf = (days: RosterDay[], employeeId: number, code: string) =>
  days.filter((day) => day.employeeId === employeeId && day.kind === "off" && day.code === code).map((day) => day.date)

export const plannedDaysOff = (days: RosterDay[], employeeId: number, month: string) =>
  [plainDayOff, requestedDayOff].flatMap((code) => daysOf(days, employeeId, code)).filter((date) => date.startsWith(month + "-")).length

/**
 * The hours free for the chosen dates. Those another unit has in force are part of the balance, not of what is planned here. The balance came with the page, so days saved since then are taken off here and
 * the chosen ones are given back. A past month sets nothing aside until it is sent, and 長假 days take no hours.
 */
export function leaveRoom({ code, availableMinutes, loaded, current, employeeId, month, today, dates, away }: {
  code: LeaveDayOff
  availableMinutes: number
  loaded: RosterDay[]
  current: RosterDay[]
  employeeId: number
  month: string
  today: string
  dates: string[]
  away(date: string): boolean
}): LeaveRoom {
  const here = (days: RosterDay[]) => days.filter((day) => !day.unit)
  const inMonth = (date: string) => date.startsWith(month + "-") && !away(date)
  const setAside = month < today.slice(0, 7) ? 0 : daysOf(here(loaded), employeeId, code).filter(inMonth).length
  const planned = daysOf(here(current), employeeId, code).filter(inMonth)
  const kept = planned.filter((date) => dates.includes(date)).length
  return { minutes: availableMinutes + (setAside - planned.length + kept) * leaveDayMinutes, kept }
}

/** Whole days the hours make; none while the balance is below zero. */
export const wholeDays = (minutes: number) => Math.max(0, Math.floor(minutes / leaveDayMinutes))

/** Why the day off cannot be planned on this many dates. Saving dates that hold it already adds nothing, so that always goes. */
export function leavePlanProblem(code: LeaveDayOff, room: LeaveRoom, dates: number) {
  const days = wholeDays(room.minutes)
  if (dates <= Math.max(days, room.kept)) return undefined
  const { hours, day } = leaveDaysOff[code]
  return days ? `${hours}餘額不足，這次最多可排 ${days} 天。` : `${hours}餘額不足 8 小時，不能排${day}。`
}
