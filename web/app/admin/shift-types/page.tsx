import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../../components/animated-main"
import { FeatureHeader } from "../../../components/feature-header"
import { PortalEntry } from "../../../components/portal"
import { ShiftTypeSettings } from "../../../components/shift-type-settings"
import { AppShell } from "../../../components/shell"
import { shiftTypeSettingsFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import { readShiftTypes } from "../../../lib/shift-types-db"
import { Notice } from "../../../components/notice"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: shiftTypeSettingsFeature.title }

export default async function AdminShiftTypesPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={shiftTypeSettingsFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  const [overview, identitySwitch] = await Promise.all([readShiftTypes(mode), rosterSwitchView(mode)])
  if ("error" in overview && overview.status === 403) notFound()
  if ("error" in overview && overview.status === 401) return <PortalEntry feature={shiftTypeSettingsFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={shiftTypeSettingsFeature} />
          {"error" in overview ? <Notice tone="error" text={overview.error} /> : <ShiftTypeSettings initial={overview} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
