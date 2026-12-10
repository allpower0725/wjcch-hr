import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import FeatureRoute from "../[feature]/page"
import { AnimatedMain } from "../../components/animated-main"
import { AttendanceView } from "../../components/attendance-view"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { validAttendanceMonth } from "../../lib/attendance"
import { readMyAttendance } from "../../lib/attendance-db"
import { attendanceFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { taipeiDate } from "../../lib/roster-draft"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: attendanceFeature.title }

export default async function AttendancePage({ searchParams }: PageProps<"/attendance">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: attendanceFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={attendanceFeature} database hosted={hosted} />

  const { month: requested } = await searchParams
  if (requested !== undefined && !validAttendanceMonth(requested)) notFound()
  const month = requested ?? taipeiDate().slice(0, 7)

  // The month always belongs to the person who signed in, even while an identity switch is active.
  const [attendance, identitySwitch] = await Promise.all([readMyAttendance(mode, month), rosterSwitchView(mode)])
  if ("error" in attendance && attendance.status === 401) return <PortalEntry feature={attendanceFeature} database hosted={hosted} />
  if ("error" in attendance && attendance.status === 400) notFound()

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <header className={styles.pageHeader}>
            <Button className={styles.back} render={<PortalLink href="/" />} aria-label="返回工作台">
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={styles.title}>{attendanceFeature.title}</h1>
          </header>
          {"error" in attendance
            ? <p className="notice error">{attendance.error}</p>
            : <AttendanceView key={attendance.month} attendance={attendance} switched={Boolean(identitySwitch && !("error" in identitySwitch))} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
