import type { Metadata } from "next"
import { headers } from "next/headers"
import FeatureRoute from "../[feature]/page"
import { AnimatedMain } from "../../components/animated-main"
import { FeatureHeader } from "../../components/feature-header"
import { MyProfilePage } from "../../components/my-profile"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { readPageAttention } from "../../lib/attention-items-db"
import { profileFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { readMyProfile } from "../../lib/profile-db"
import { isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { Notice } from "../../components/notice"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: profileFeature.title }

export default async function ProfilePage({ searchParams }: PageProps<"/profile">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: profileFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={profileFeature} database hosted={hosted} />

  const [result, identitySwitch, attention] = await Promise.all([
    readMyProfile(mode), rosterSwitchView(mode), readPageAttention(mode, "profile"),
  ])
  if ("error" in result && result.status === 401) return <PortalEntry feature={profileFeature} database hosted={hosted} />

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <FeatureHeader feature={profileFeature} />
          {identitySwitch && "person" in identitySwitch && (
            <Notice tone="info" text="此頁不隨身分切換，顯示的是您本人的資料。" />
          )}
          {"error" in result
            ? <Notice tone="error" text={result.error} />
            : <MyProfilePage view={result} attention={attention} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
