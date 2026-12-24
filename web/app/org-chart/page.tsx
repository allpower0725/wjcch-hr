import type { Metadata } from "next"
import { headers } from "next/headers"
import FeatureRoute from "../[feature]/page"
import { AnimatedMain } from "../../components/animated-main"
import { FeatureHeader } from "../../components/feature-header"
import { OrgChart } from "../../components/org-chart"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { orgChartFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { readOrgChart } from "../../lib/org-chart-db"
import { isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { Notice } from "../../components/notice"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: orgChartFeature.title }

export default async function OrgChartPage({ searchParams }: PageProps<"/org-chart">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: orgChartFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={orgChartFeature} database hosted={hosted} />

  const [chart, identitySwitch] = await Promise.all([readOrgChart(mode), rosterSwitchView(mode)])
  if ("error" in chart && chart.status === 401) return <PortalEntry feature={orgChartFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={orgChartFeature} />
          {"error" in chart ? <Notice tone="error" text={chart.error} /> : <OrgChart data={chart} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
