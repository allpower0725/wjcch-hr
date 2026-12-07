import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../../components/animated-main"
import { FeatureAccessAdmin } from "../../../components/feature-access-admin"
import { PortalLink } from "../../../components/loading-state"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import { readFeatureAccess } from "../../../lib/feature-access-db"
import { featureAccessFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: featureAccessFeature.title }

export default async function AdminFeatureAccessPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={featureAccessFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  const [overview, identitySwitch] = await Promise.all([readFeatureAccess(mode), rosterSwitchView(mode)])
  if ("error" in overview && overview.status === 403) notFound()
  if ("error" in overview && overview.status === 401) return <PortalEntry feature={featureAccessFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <header className={styles.pageHeader}>
            <Button className={styles.back} render={<PortalLink href="/" />} aria-label="返回工作台">
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={styles.title}>{featureAccessFeature.title}</h1>
          </header>
          {"error" in overview ? <p className="notice error">{overview.error}</p> : <FeatureAccessAdmin initial={overview} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
