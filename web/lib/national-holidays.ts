import { lunarDateOf, lunarNewYear, solarTerm } from "./lunar"

export type NationalHoliday = { date: string; title: string }

const shift = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/**
 * The days off in a year under the 2025 紀念日及節日實施條例, as the hospital counts them: no make-up days, and a
 * holiday on a weekend stays where it falls. Children's Day moves when it shares 4/4 with 清明: to the day before, or
 * to the day after when 4/4 is a Thursday. Throws a RangeError outside the built-in lunar range.
 */
export function nationalHolidays(year: number): NationalHoliday[] {
  const newYear = lunarNewYear(year)
  const qingming = ["03", "04", "05", "06"].map((day) => `${year}-04-${day}`).find((date) => solarTerm(date) === "清明")
  if (!qingming) throw new RangeError(`No 清明 in ${year}`)
  let children = `${year}-04-04`
  if (children === qingming) children = shift(children, new Date(`${children}T00:00:00Z`).getUTCDay() === 4 ? 1 : -1)

  const holidays: NationalHoliday[] = [
    { date: `${year}-01-01`, title: "開國紀念日" },
    { date: shift(newYear, -2), title: "小年夜" },
    { date: shift(newYear, -1), title: "除夕" },
    { date: newYear, title: "春節初一" },
    { date: shift(newYear, 1), title: "春節初二" },
    { date: shift(newYear, 2), title: "春節初三" },
    { date: `${year}-02-28`, title: "和平紀念日" },
    { date: children, title: "兒童節" },
    { date: qingming, title: "清明節" },
    { date: `${year}-05-01`, title: "勞動節" },
    { date: lunarDateOf(year, 5, 5), title: "端午節" },
    { date: lunarDateOf(year, 8, 15), title: "中秋節" },
    { date: `${year}-09-28`, title: "教師節" },
    { date: `${year}-10-10`, title: "國慶日" },
    { date: `${year}-10-25`, title: "光復節" },
    { date: `${year}-12-25`, title: "行憲紀念日" },
  ].sort((a, b) => a.date.localeCompare(b.date))

  // The calendar keeps one holiday a day, so two on the same day (中秋 on 9/28 in 2042) share one entry.
  return holidays.reduce<NationalHoliday[]>((list, item) => {
    const last = list.at(-1)
    if (last?.date === item.date) last.title += `、${item.title}`
    else list.push({ ...item })
    return list
  }, [])
}
