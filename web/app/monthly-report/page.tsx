import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../components/animated-main"
import { FeatureHeader } from "../../components/feature-header"
import { MonthlyChartsBoard } from "../../components/monthly-charts"
import { MonthlyReportBoard } from "../../components/monthly-report"
import { Notice } from "../../components/notice"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { monthlyReportFeature } from "../../lib/features"
import { monthStats, validCalendarMonth } from "../../lib/hospital-calendar"
import { readCalendar } from "../../lib/hospital-calendar-db"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { parseReportQuery } from "../../lib/monthly-report"
import { readReportCharts, readShiftReport } from "../../lib/monthly-report-db"
import { isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { taipeiDate } from "../../lib/roster-draft"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: monthlyReportFeature.title }

export default async function MonthlyReportPage({ searchParams }: PageProps<"/monthly-report">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={monthlyReportFeature} database hosted={hosted} />

  const query = parseReportQuery(await searchParams, taipeiDate())
  if (!query) notFound()

  // Access follows the actual sign-in, not the identity being switched to.
  const charts = query.view === "charts"
  const [report, calendar, identitySwitch] = await Promise.all([
    (charts ? readReportCharts : readShiftReport)(mode, query.month, query.unit),
    charts && validCalendarMonth(query.month) ? readCalendar(mode, query.month) : undefined,
    rosterSwitchView(mode),
  ])
  if ("error" in report && report.status === 401) return <PortalEntry feature={monthlyReportFeature} database hosted={hosted} />
  if ("error" in report && [400, 403, 404].includes(report.status)) notFound()

  // Without the calendar the charts leave its hours out.
  const calendarHours = calendar && "holidays" in calendar
    ? monthStats(query.month, calendar.holidays.map((holiday) => holiday.date)).hours : undefined

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={monthlyReportFeature} />
          {"error" in report ? <Notice tone="error" text={report.error} />
            : "people" in report ? <MonthlyChartsBoard report={report} calendarHours={calendarHours} />
              : <MonthlyReportBoard report={report} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
