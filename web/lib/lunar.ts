import { lunarDataFirstYear, lunarDataLastYear, lunarMonthStarts, solarTermDays } from "./lunar-data"

/** The days the built-in lunar calendar and solar terms cover. */
export const lunarRange = { first: `${lunarDataFirstYear}-01-01`, last: `${lunarDataLastYear}-12-31` } as const

export type LunarDate = { month: number; leap: boolean; day: number }

const solarTerms = ["小寒", "大寒", "立春", "雨水", "驚蟄", "春分", "清明", "穀雨", "立夏", "小滿", "芒種", "夏至",
  "小暑", "大暑", "立秋", "處暑", "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至"]
const numerals = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"]
const monthNames = ["", "正月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"]
// A calendar cell holds two characters, so the eleventh and twelfth months take their customary names.
const cellMonths = ["", "正月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "冬月", "臘月"]
const tens = ["初", "十", "廿", "三"]

const dayNumber = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86400000

const months = lunarMonthStarts.split(" ").map((entry) => ({
  start: dayNumber(`${entry.slice(0, 4)}-${entry.slice(4, 6)}-${entry.slice(6, 8)}`),
  month: Number.parseInt(entry.slice(9), 10),
  leap: entry.endsWith("+"),
}))

const inRange = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= lunarRange.first && date <= lunarRange.last

const isoDate = (day: number) => new Date(day * 86400000).toISOString().slice(0, 10)

/** The lunar month and day of a date (YYYY-MM-DD) inside the built-in range. */
export function lunarDate(date: string): LunarDate | undefined {
  if (!inRange(date)) return
  const day = dayNumber(date)
  let low = 0
  let high = months.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (months[middle].start <= day) low = middle
    else high = middle - 1
  }
  const found = months[low]
  return { month: found.month, leap: found.leap, day: day - found.start + 1 }
}

/** The solar term that falls on a date, if any. */
export function solarTerm(date: string): string | undefined {
  if (!inRange(date)) return
  const days = solarTermDays[Number(date.slice(0, 4)) - lunarDataFirstYear]
  const month = Number(date.slice(5, 7))
  for (const index of [month * 2 - 2, month * 2 - 1]) {
    if (days.slice(index * 2, index * 2 + 2) === date.slice(8, 10)) return solarTerms[index]
  }
}

function dayName(day: number) {
  if (day === 10) return "初十"
  if (day === 20) return "二十"
  if (day === 30) return "三十"
  return tens[Math.floor(day / 10)] + numerals[day % 10]
}

/** Two characters under a calendar date: the solar term, else the month on its first day, else the lunar day. */
export function lunarCellText(date: string): string | undefined {
  const lunar = lunarDate(date)
  if (!lunar) return
  const term = solarTerm(date)
  if (term) return term
  if (lunar.day === 1) return lunar.leap ? `閏${numerals[lunar.month]}` : cellMonths[lunar.month]
  return dayName(lunar.day)
}

/** The full lunar date for reading out, such as 農曆十二月廿八 or 農曆閏四月初一. */
export function lunarLabel(date: string): string | undefined {
  const lunar = lunarDate(date)
  if (!lunar) return
  return `農曆${lunar.leap ? "閏" : ""}${monthNames[lunar.month]}${dayName(lunar.day)}`
}

/** The date in a Gregorian year on which a lunar month (not a leap one) and day fall. */
export function lunarDateOf(year: number, month: number, day: number): string {
  const found = months.find((item) => !item.leap && item.month === month
    && new Date((item.start + day - 1) * 86400000).getUTCFullYear() === year)
  if (!found || year < lunarDataFirstYear || year > lunarDataLastYear) throw new RangeError(`No lunar ${month}/${day} in ${year}`)
  return isoDate(found.start + day - 1)
}

/** The first day of the lunar year that begins in a Gregorian year. */
export const lunarNewYear = (year: number) => lunarDateOf(year, 1, 1)
