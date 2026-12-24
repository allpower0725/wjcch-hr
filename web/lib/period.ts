import { offsetDate, offsetMonth, weekdayName } from "./roster-calendar"

/** A period a page turns by: 2026, 2026-12 or 2026-12-24. All of them sort as text. */
export type PeriodUnit = "year" | "month" | "day"

export const periodBounds: Record<PeriodUnit, { min: string; max: string }> = {
  year: { min: "1000", max: "9999" },
  month: { min: "1000-01", max: "9999-12" },
  day: { min: "1000-01-01", max: "9999-12-31" },
}

export const periodSteps: Record<PeriodUnit, { previous: string; next: string; pick: string }> = {
  year: { previous: "前一年", next: "後一年", pick: "選擇年份" },
  month: { previous: "上個月", next: "下個月", pick: "選擇月份" },
  day: { previous: "前一天", next: "後一天", pick: "選擇日期" },
}

export function offsetPeriod(unit: PeriodUnit, value: string, offset: number) {
  if (unit === "year") return String(Number(value) + offset).padStart(4, "0")
  return unit === "month" ? offsetMonth(value, offset) : offsetDate(value, offset)
}

/** 2026年, 2026年12月 or 2026年12月24日, with the weekday beside a day. */
export function periodText(unit: PeriodUnit, value: string) {
  const [year, month, day] = value.split("-").map(Number)
  if (unit === "year") return { name: `${year}年` }
  return unit === "month" ? { name: `${year}年${month}月` } : { name: `${year}年${month}月${day}日`, detail: `週${weekdayName(value)}` }
}

/** The nearest period that can be opened. */
export const clampPeriod = (value: string, min: string, max: string) => (value < min ? min : value > max ? max : value)

export const pickerColumns = 3
const pageSize = 12

/** The twelve years or months picked from at once: a year's months, or twelve years counted from the first one offered. */
export function pickerPage(unit: "year" | "month", value: string, min: string, max: string) {
  const year = Number(value.slice(0, 4))
  if (unit === "month") {
    const months = Array.from({ length: pageSize }, (_, index) => `${value.slice(0, 4)}-${String(index + 1).padStart(2, "0")}`)
    return { title: `${year}年`, cells: months, previous: months[0] > min, next: months[pageSize - 1] < max }
  }
  const first = Number(min) + Math.floor((year - Number(min)) / pageSize) * pageSize
  const years = Array.from({ length: pageSize }, (_, index) => String(first + index)).filter((item) => item <= max)
  return { title: `${years[0]}–${years[years.length - 1]}年`, cells: years, previous: years[0] > min, next: years[years.length - 1] < max }
}

const keySteps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -pickerColumns, ArrowDown: pickerColumns }

/** Where a key moves in the picker, on into the next twelve; nothing where no period lies that way. */
export function pickerKey(unit: "year" | "month", value: string, key: string, min: string, max: string) {
  const target = key in keySteps ? offsetPeriod(unit, value, keySteps[key]) : undefined
  return target && target >= min && target <= max ? target : undefined
}
