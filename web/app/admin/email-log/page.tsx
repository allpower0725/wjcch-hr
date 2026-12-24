import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../../components/animated-main"
import { EmailLogView } from "../../../components/email-log"
import { FeatureHeader } from "../../../components/feature-header"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import { readEmailLog, readEmailLogPage } from "../../../lib/email-log-db"
import { emailLogFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import { Notice } from "../../../components/notice"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: emailLogFeature.title }

export default async function AdminEmailLogPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={emailLogFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  // Access follows the actual sign-in; the database checks the system administrator grant.
  const [log, identitySwitch] = await Promise.all([readEmailLog(mode, "all"), rosterSwitchView(mode)])
  // Messages that failed today are what the card's 關注標籤 counts, so the list opens on the failed ones.
  const failed = !("error" in log) && log.today.failed > 0 ? await readEmailLogPage(mode, "failed", null) : undefined
  const failedOnly = failed && !("error" in failed) ? failed : undefined
  if ("error" in log && log.status === 403) notFound()
  if ("error" in log && log.status === 401) return <PortalEntry feature={emailLogFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={emailLogFeature} />
          {"error" in log ? <Notice tone="error" text={log.error} />
            : <EmailLogView initial={{ ...log, ...failedOnly }} initialStatus={failedOnly ? "failed" : "all"}
              canCheck={mode === "cloud-pilot" || mode === "local"} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
