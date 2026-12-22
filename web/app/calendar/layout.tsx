import type { ReactNode } from "react"
import { CalendarUpdatesKeeper } from "../../components/calendar-updates"

/** Stays while the months turn and goes when the calendar is left, and with it the list of what changed. */
export default function CalendarLayout({ children }: { children: ReactNode }) {
  return <CalendarUpdatesKeeper>{children}</CalendarUpdatesKeeper>
}
