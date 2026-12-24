import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../../components/animated-main"
import { DataInitialization } from "../../../components/data-initialization"
import { FeatureHeader } from "../../../components/feature-header"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import { dataInitialization } from "../../../lib/data-initialization-db"
import { dataInitializationFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import { Notice } from "../../../components/notice"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: dataInitializationFeature.title }

export default async function AdminDataInitializationPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={dataInitializationFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  const [preview, identitySwitch] = await Promise.all([dataInitialization(mode), rosterSwitchView(mode)])
  if ("error" in preview && preview.status === 403) notFound()
  if ("error" in preview && preview.status === 401) return <PortalEntry feature={dataInitializationFeature} database hosted={hosted} />

  const environment = mode === "cloud-pilot" ? "正式環境" : mode === "pilot" ? "本機主庫" : "隔離測試環境"
  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={dataInitializationFeature} />
          {"error" in preview ? <Notice tone="error" text={preview.error} />
            : <DataInitialization initialCounts={preview.counts} environment={environment} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
