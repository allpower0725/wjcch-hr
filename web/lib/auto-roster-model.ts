import {
  autoDayOff, covers, isAutoDayOff, needIndex, onDuty, restBetween, stretches, workMinutes, type AutoFilled, type AutoInput,
} from "./auto-roster"
import { dateWeekday, dayMinutes, monthDates, offsetDate, type MinuteRange } from "./roster-calendar"

/** What each thing a roster should avoid costs. These may be tuned later from what heads change; the unit's rules may not. */
export const autoPreferences = {
  /** One person missing in a span. */
  short: 1000,
  /** A day not worked though the person's days off are covered. */
  idle: 100,
  /** The first person more than needed in a span, and every further one. */
  over: 20,
  crowd: 60,
  /** Anyone in a span that needs nobody: more than an idle day, so that nobody comes in for nothing. */
  closed: 150,
  /** A single day of work between days off. */
  single: 6,
  /** Another kind of shift the next day. */
  change: 4,
  /** A shift the person seldom works. */
  seldom: 2,
  /** Each day between the most and the fewest weekend days, and the most nights and long shifts anyone has. */
  weekends: 5,
  nights: 3,
  long: 3,
}
export type AutoPreferences = typeof autoPreferences

type Term = [coefficient: number, variable: string]
export type AutoModel = {
  /** The problem in the LP format; empty when there is nothing to choose. */
  text: string
  /** Reads the plan from the value each variable got. */
  read(value: (variable: string) => number): AutoFilled[]
}

type Kind = "day" | "evening" | "night"
const kindOf = (ranges: MinuteRange[]): Kind => {
  const start = Math.min(...ranges.map((range) => range.start)) % dayMinutes
  return start >= 20 * 60 || start < 5 * 60 ? "night" : start >= 12 * 60 ? "evening" : "day"
}
const isLong = (ranges: MinuteRange[]) => workMinutes(ranges) >= 10 * 60
const number = (value: number) => String(Math.round(value * 1000) / 1000)

/** Puts the month as a problem of choosing at most one shift for every person and open day. */
export function autoModel(input: AutoInput, preferences: AutoPreferences = autoPreferences): AutoModel {
  const { setting, holidays } = input
  const dates = monthDates(input.month)
  const shifts = new Map(input.shifts.map((shift) => [shift.code, shift.ranges]))
  const rows: string[] = []
  const goal: Term[] = []
  const choices: string[] = []
  const settled: AutoFilled[] = []

  const terms = (list: Term[]) => list.map(([coefficient, name]) => `${coefficient < 0 ? "-" : "+"} ${number(Math.abs(coefficient))} ${name}`)
  // Lines of the format have a limited length.
  const wrap = (parts: string[]) => parts.reduce((text, part, index) => text + (index % 12 === 0 ? "\n  " : " ") + part, "")
  const rule = (list: Term[], sign: "<=" | ">=" | "=", limit: number) => {
    if (list.length) rows.push(` c${rows.length}:${wrap(terms(list))} ${sign} ${number(limit)}`)
  }
  const cost = (weight: number, name: string) => goal.push([weight, name])

  const people = input.people.map((person, index) => {
    const own = setting.people.find((item) => item.employeeId === person.employeeId)
    const codes = (own?.codes ?? []).filter((code) => shifts.has(code))
    const known = new Map([...person.row].map(([date, day]) => [date, day.ranges]))
    const open = new Set<string>()
    if (own?.mode === "fixed" && codes.length) {
      for (const date of person.open) {
        const code = needIndex(date, holidays) < 5 ? codes[0] : autoDayOff
        settled.push({ employeeId: person.employeeId, date, code })
        known.set(date, code === autoDayOff ? [] : shifts.get(code)!)
      }
    } else if (own?.mode === "rotate" && codes.length) for (const date of person.open) open.add(date)
    const name = (date: string, code: string) => `x_${index}_${dates.indexOf(date)}_${codes.indexOf(code)}`
    /** The choices of a day whose shift passes the test, as terms of a sum. */
    const pick = (date: string, coefficient = 1, test: (ranges: MinuteRange[]) => boolean = () => true): Term[] =>
      open.has(date) ? codes.filter((code) => test(shifts.get(code)!)).map((code) => [coefficient, name(date, code)]) : []
    /** What is known of a day passes the test: 1, or 0. */
    const fixed = (date: string, test: (ranges: MinuteRange[]) => boolean = () => true) => {
      const ranges = open.has(date) ? undefined : known.get(date)
      return ranges?.length && test(ranges) ? 1 : 0
    }
    /** The same, only where it staffs this unit. */
    const here = (date: string, test: (ranges: MinuteRange[]) => boolean) => person.elsewhere?.has(date) ? 0 : fixed(date, test)
    return { ...person, index, codes, known, open, name, pick, fixed, here }
  })
  const free = people.filter((person) => person.open.size)
  const everyShift = [...shifts.values(), ...people.flatMap((person) => [...person.known.values()].filter((ranges) => ranges.length))]

  for (const person of free) {
    const { index, codes, known, open, name, pick, fixed } = person
    for (const date of open) {
      for (const code of codes) choices.push(name(date, code))
      rule(pick(date), "<=", 1)
    }
    // Never fewer days off than asked for; a day that could be worked and is not costs something.
    const off = dates.filter((date) => isAutoDayOff(person.row.get(date)?.code ?? "")).length
    const work = Math.max(0, open.size - Math.max(0, person.daysOff - off))
    const idle = `idle_${index}`
    rule([...dates.flatMap((date) => pick(date)), [1, idle]], "=", work)
    cost(preferences.idle, idle)

    for (const date of [offsetDate(dates[0], -1), ...dates]) {
      const next = offsetDate(date, 1)
      if (!open.has(date) && !open.has(next)) continue
      const today = open.has(date) ? codes : []
      if (!open.has(date)) {
        const ranges = known.get(date)
        if (ranges?.length) rule(pick(next, 1, (after) => restBetween(ranges, after) < setting.minRest), "<=", 0)
      }
      for (const code of today) {
        const ranges = shifts.get(code)!
        const after = known.get(next)
        if (!open.has(next)) { if (after?.length && restBetween(ranges, after) < setting.minRest) rule([[1, name(date, code)]], "<=", 0) }
        else {
          const close = pick(next, 1, (item) => restBetween(ranges, item) < setting.minRest)
          if (close.length) rule([[1, name(date, code)], ...close], "<=", 1)
        }
      }
      // Another kind of shift the next day.
      for (const [first, second] of [["day", "evening"], ["day", "night"], ["evening", "night"], ["evening", "day"], ["night", "day"], ["night", "evening"]] as const) {
        const list = [...pick(date, 1, (ranges) => kindOf(ranges) === first), ...pick(next, 1, (ranges) => kindOf(ranges) === second)]
        const constant = fixed(date, (ranges) => kindOf(ranges) === first) + fixed(next, (ranges) => kindOf(ranges) === second)
        if (!list.length || (constant === 0 && (!pick(date, 1, (ranges) => kindOf(ranges) === first).length || !pick(next, 1, (ranges) => kindOf(ranges) === second).length))) continue
        const change = `change_${index}_${dates.indexOf(date) + 1}_${first[0]}${second[0]}`
        rule([...list, [-1, change]], "<=", 1 - constant)
        cost(preferences.change, change)
      }
    }
    dates.forEach((date, place) => {
      const window = Array.from({ length: setting.maxRun + 1 }, (_, back) => offsetDate(date, -back))
      const list = window.flatMap((day) => pick(day))
      rule(list, "<=", Math.max(0, setting.maxRun - window.reduce((total, day) => total + fixed(day), 0)))
      // A run that days planned already go on with past this date.
      if (place > 0 && place < dates.length - 1 && open.has(date)) {
        const [last, next] = [offsetDate(date, -1), offsetDate(date, 1)]
        const single = `single_${index}_${place}`
        if (!fixed(last) && !fixed(next)) {
          rule([...pick(date), ...pick(last, -1), ...pick(next, -1), [-1, single]], "<=", 0)
          cost(preferences.single, single)
        }
      }
    })
    const total = Object.values(person.past).reduce((sum, count) => sum + count, 0)
    for (const code of codes) {
      if (codes.length > 1 && total && (person.past[code] ?? 0) < total * 0.1) for (const date of open) cost(preferences.seldom, name(date, code))
    }
    // Shared evenly between those who are there for most of the month.
    if (work >= dates.length / 2) {
      const weekends = dates.filter((date) => dateWeekday(date) % 6 === 0)
      const share = (list: Term[], constant: number, most: string, least?: string) => {
        if (!list.length) return
        rule([...list, [-1, most]], "<=", -constant)
        if (least) rule([...list, [-1, least]], ">=", -constant)
      }
      const count = (days: string[], test?: (ranges: MinuteRange[]) => boolean) => days.reduce((sum, day) => sum + fixed(day, test), 0)
      share(weekends.flatMap((date) => pick(date)), count(weekends), "weekend_most", "weekend_least")
      share(dates.flatMap((date) => pick(date, 1, (ranges) => kindOf(ranges) === "night")), count(dates, (ranges) => kindOf(ranges) === "night"), "night_most")
      share(dates.flatMap((date) => pick(date, 1, isLong)), count(dates, isLong), "long_most")
    }
  }
  const used = (name: string) => rows.some((row) => row.includes(name))
  if (used("weekend_most")) { cost(preferences.weekends, "weekend_most"); cost(-preferences.weekends, "weekend_least") }
  if (used("night_most")) cost(preferences.nights, "night_most")
  if (used("long_most")) cost(preferences.long, "long_most")

  // The night after the last day is staffed by that day's shifts, so it is planned here too.
  for (const date of [...dates, offsetDate(dates.at(-1)!, 1)]) {
    const after = !dates.includes(date)
    const last = offsetDate(date, -1)
    setting.spans.forEach((span, place) => {
      const parts = stretches(span, everyShift)
      const carries = (part: MinuteRange) => [...shifts.values()].some((ranges) => covers(onDuty(ranges), part.start + dayMinutes, part.end + dayMinutes))
      if (after && !parts.every(carries)) return
      const need = span.need[needIndex(date, holidays)]
      const id = `${dates.indexOf(last) + 1}_${place}`
      let staffed = false
      for (const { start, end } of parts) {
        const today = (ranges: MinuteRange[]) => covers(onDuty(ranges), start, end)
        const carried = (ranges: MinuteRange[]) => covers(onDuty(ranges), start + dayMinutes, end + dayMinutes)
        const list = people.flatMap((person) => [...after ? [] : person.pick(date, 1, today), ...person.pick(last, 1, carried)])
        const here = people.reduce((total, person) => total + (after ? 0 : person.here(date, today)) + person.here(last, carried), 0)
        if (!list.length) continue
        staffed = true
        if (need > here) rule([...list, [1, `short_${id}`]], ">=", need - here)
        rule([...list, [-1, `over_${id}`], [-1, `crowd_${id}`]], "<=", need - here)
      }
      if (!staffed) return
      if (need) {
        cost(preferences.short, `short_${id}`)
        rule([[1, `over_${id}`]], "<=", 1)
        cost(preferences.over, `over_${id}`)
        cost(preferences.crowd, `crowd_${id}`)
      } else {
        cost(preferences.closed, `over_${id}`)
        cost(preferences.closed, `crowd_${id}`)
      }
    })
  }

  return {
    text: choices.length ? `Minimize\n obj:${wrap(terms(goal))}\nSubject To\n${rows.join("\n")}\nBinary${wrap(choices)}\nEnd\n` : "",
    read: (value) => [...settled, ...free.flatMap((person) => [...person.open].map((date) => ({
      employeeId: person.employeeId, date,
      code: person.codes.find((code) => value(person.name(date, code)) > 0.5) ?? autoDayOff,
    })))],
  }
}
