import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../../components/animated-main"
import { FeatureHeader } from "../../../components/feature-header"
import { PortalEntry } from "../../../components/portal"
import { PunchRosterCheckView } from "../../../components/punch-roster-check"
import { AppShell } from "../../../components/shell"
import { punchRosterFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { readPunchRosterCheck } from "../../../lib/punch-roster-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import { Notice } from "../../../components/notice"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: punchRosterFeature.title }

export default async function AdminPunchRosterPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={punchRosterFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  // Access follows the actual sign-in; the database checks the system administrator grant.
  const [check, identitySwitch] = await Promise.all([readPunchRosterCheck(mode), rosterSwitchView(mode)])
  if ("error" in check && check.status === 403) notFound()
  if ("error" in check && check.status === 401) return <PortalEntry feature={punchRosterFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={punchRosterFeature} />
          {"error" in check ? <Notice tone="error" text={check.error} /> : <PunchRosterCheckView check={check} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
