import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../components/animated-main"
import { FeatureHeader } from "../../components/feature-header"
import { MonthlyReportBoard } from "../../components/monthly-report"
import { Notice } from "../../components/notice"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { monthlyReportFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { parseReportQuery } from "../../lib/monthly-report"
import { readShiftReport } from "../../lib/monthly-report-db"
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
  const [report, identitySwitch] = await Promise.all([readShiftReport(mode, query.month, query.unit), rosterSwitchView(mode)])
  if ("error" in report && report.status === 401) return <PortalEntry feature={monthlyReportFeature} database hosted={hosted} />
  if ("error" in report && [400, 403, 404].includes(report.status)) notFound()

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={monthlyReportFeature} />
          {"error" in report ? <Notice tone="error" text={report.error} /> : <MonthlyReportBoard report={report} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
