import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../../components/animated-main"
import { RosterInitialization } from "../../../components/data-initialization"
import { PortalLink } from "../../../components/loading-state"
import { PortalEntry } from "../../../components/portal"
import { AppShell } from "../../../components/shell"
import { rosterInitialization } from "../../../lib/data-initialization-db"
import { dataInitializationFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../../lib/roster-db"
import styles from "../../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: dataInitializationFeature.title }

export default async function AdminDataInitializationPage() {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={dataInitializationFeature} database hosted={hosted} />
  if (identity.employee.role !== "admin") notFound()

  const [preview, identitySwitch] = await Promise.all([rosterInitialization(mode), rosterSwitchView(mode)])
  if ("error" in preview && preview.status === 403) notFound()
  if ("error" in preview && preview.status === 401) return <PortalEntry feature={dataInitializationFeature} database hosted={hosted} />

  const environment = mode === "cloud-pilot" ? "正式環境" : mode === "pilot" ? "本機主庫" : "隔離測試環境"
  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <header className={styles.pageHeader}>
            <Button className={styles.back} render={<PortalLink href="/" />} aria-label="返回工作台">
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={styles.title}>{dataInitializationFeature.title}</h1>
          </header>
          {"error" in preview ? <p className="notice error">{preview.error}</p>
            : <RosterInitialization initialCounts={preview.counts} environment={environment} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
