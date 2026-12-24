import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../../components/animated-main"
import { IdentitySwitchForm } from "../../../components/admin-identity-controls"
import { FeatureHeader } from "../../../components/feature-header"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import type { SwitchPerson } from "../../../lib/admin-identity"
import { identitySwitchFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchRequest, rosterSwitchView } from "../../../lib/roster-db"
import { Notice } from "../../../components/notice"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: identitySwitchFeature.title }

export default async function AdminIdentityPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()
  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={identitySwitchFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  const [view, targets] = await Promise.all([
    rosterSwitchView(mode),
    rosterSwitchRequest<{ people: SwitchPerson[] }>(mode, { action: "targets" }, undefined)
      .catch(() => ({ status: 503, error: "暫時無法讀取可切換的在職員工。" })),
  ])
  if ("error" in targets && targets.status === 403) notFound()

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={view}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={identitySwitchFeature} />
          {"error" in targets ? <Notice tone="error" role="alert" text={targets.error} />
            : <IdentitySwitchForm people={targets.people} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
