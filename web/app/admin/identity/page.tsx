import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../../components/animated-main"
import { IdentitySwitchForm } from "../../../components/admin-identity-controls"
import { LogoutButton } from "../../../components/auth-client"
import { PortalLink } from "../../../components/loading-state"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import type { SwitchPerson } from "../../../lib/admin-identity"
import { identitySwitchFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchRequest, rosterSwitchView } from "../../../lib/roster-db"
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
    <AppShell database hosted={hosted} identitySwitch={view} actions={<LogoutButton database />}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <header className={styles.pageHeader}>
            <Button className={styles.back} render={<PortalLink href="/" />} aria-label="返回工作台">
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={styles.title}>身分切換</h1>
          </header>
          {"error" in targets ? <p className="notice error" role="alert">{targets.error}</p>
            : <IdentitySwitchForm people={targets.people} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
