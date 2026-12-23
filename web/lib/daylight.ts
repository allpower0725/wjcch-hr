/** The light the home page's hospital grounds are drawn in. */
export type Daylight = "dawn" | "day" | "dusk" | "night"

/** 清晨 05:00–07:59, 白天 08:00–15:59, 傍晚 16:00–17:59, 夜間 18:00–04:59. */
export function daylightAt(hour: number): Daylight {
  if (hour >= 5 && hour < 8) return "dawn"
  if (hour >= 8 && hour < 16) return "day"
  if (hour >= 16 && hour < 18) return "dusk"
  return "night"
}

const taipeiHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Taipei", hour: "2-digit", hourCycle: "h23" })

/** The light in Taipei at a moment. Decided on the server, so the page arrives already drawn. */
export const taipeiDaylight = (now = new Date()) => daylightAt(Number(taipeiHour.format(now)))
