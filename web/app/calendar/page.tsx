import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import FeatureRoute from "../[feature]/page"
import { AnimatedMain } from "../../components/animated-main"
import { FeatureHeader } from "../../components/feature-header"
import { AttentionSeen } from "../../components/home-attention"
import { HospitalCalendar } from "../../components/hospital-calendar"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { readCalendarUpdates } from "../../lib/attention-items-db"
import { calendarFeature } from "../../lib/features"
import { initialCalendarDate, validCalendarDate, validCalendarMonth } from "../../lib/hospital-calendar"
import { readCalendar } from "../../lib/hospital-calendar-db"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { canUseRosterDrafts, isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { taipeiDate } from "../../lib/roster-draft"
import { Notice } from "../../components/notice"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: calendarFeature.title }

export default async function CalendarPage({ searchParams }: PageProps<"/calendar">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: calendarFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={calendarFeature} database hosted={hosted} />

  // A date opens its month on that day and wins over a month given with it.
  const { month: requestedMonth, date: requestedDate } = await searchParams
  if (requestedDate !== undefined && !validCalendarDate(requestedDate)) notFound()
  if (requestedDate === undefined && requestedMonth !== undefined && !validCalendarMonth(requestedMonth)) notFound()
  const month = typeof requestedDate === "string" ? requestedDate.slice(0, 7)
    : typeof requestedMonth === "string" ? requestedMonth : taipeiDate().slice(0, 7)

  const [calendar, identitySwitch, updates] = await Promise.all([
    readCalendar(mode, month), rosterSwitchView(mode), readCalendarUpdates(mode),
  ])
  if ("error" in calendar && calendar.status === 401) return <PortalEntry feature={calendarFeature} database hosted={hosted} />
  if ("error" in calendar && calendar.status === 400) notFound()

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={calendarFeature} />
          {"error" in calendar
            ? <Notice tone="error" text={calendar.error} />
            : <HospitalCalendar key={calendar.month} overview={calendar} updates={updates}
              selectedDate={initialCalendarDate(calendar.month, calendar.today,
                typeof requestedDate === "string" ? requestedDate : undefined)} />}
          {/* Opening the calendar clears its 關注標籤 on the home page, for the actual sign-in. */}
          {!("error" in calendar) && canUseRosterDrafts(mode) && <AttentionSeen feature="calendar" />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
