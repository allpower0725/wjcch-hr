import type { RosterDay } from "./roster-draft"

/** The days off the shift dialog plans: 一般休假 is only counted, 特休假 takes 8 hours of the person's 特休 each. */
export const plainDayOff = "R"
export const annualDayOff = "AL"
const annualDayMinutes = 480

/** The person's 特休 as the database reports it with the roster; without an opening balance there is none to plan. */
export type AnnualPlan = { set: false } | { set: true; availableMinutes: number }
/** What the chosen dates can take: the hours free for them, and how many of them are planned as 特休 already. */
export type AnnualRoom = { minutes: number; kept: number }

const daysOf = (days: RosterDay[], employeeId: number, code: string) =>
  days.filter((day) => day.employeeId === employeeId && day.kind === "off" && day.code === code).map((day) => day.date)

export const plannedDaysOff = (days: RosterDay[], employeeId: number, month: string) =>
  daysOf(days, employeeId, plainDayOff).filter((date) => date.startsWith(month + "-")).length

/**
 * The hours free for the chosen dates. The balance came with the page, so days saved since then are taken off here and
 * the chosen ones are given back. A past month sets nothing aside until it is sent, and 長假 days take no 特休.
 */
export function annualRoom({ availableMinutes, loaded, current, employeeId, month, today, dates, away }: {
  availableMinutes: number
  loaded: RosterDay[]
  current: RosterDay[]
  employeeId: number
  month: string
  today: string
  dates: string[]
  away(date: string): boolean
}): AnnualRoom {
  const inMonth = (date: string) => date.startsWith(month + "-") && !away(date)
  const setAside = month < today.slice(0, 7) ? 0 : daysOf(loaded, employeeId, annualDayOff).filter(inMonth).length
  const planned = daysOf(current, employeeId, annualDayOff).filter(inMonth)
  const kept = planned.filter((date) => dates.includes(date)).length
  return { minutes: availableMinutes + (setAside - planned.length + kept) * annualDayMinutes, kept }
}

/** Whole days the hours make; none while the balance is below zero. */
export const annualDays = (minutes: number) => Math.max(0, Math.floor(minutes / annualDayMinutes))

/** Why 特休假 cannot be planned on this many dates. Saving dates that hold it already adds nothing, so that always goes. */
export function annualPlanProblem(room: AnnualRoom, dates: number) {
  const days = annualDays(room.minutes)
  if (dates <= Math.max(days, room.kept)) return undefined
  return days ? `特休餘額不足，這次最多可排 ${days} 天。` : "特休餘額不足 8 小時，不能排特休假。"
}
