import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../components/animated-main"
import { EmployeeMaintenance } from "../../components/employee-maintenance"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { readEmployeeList } from "../../lib/employee-maintenance-db"
import { emailLogFeature, employeeMaintenanceFeature, punchRosterFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { canUseRosterDrafts, rosterSwitchView } from "../../lib/roster-db"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: employeeMaintenanceFeature.title }

export default async function EmployeeMaintenancePage({ searchParams }: PageProps<"/employees">) {
  const mode = lineTestMode(await headers())
  if (!canUseRosterDrafts(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={employeeMaintenanceFeature} database hosted={hosted} />

  // Access follows the actual sign-in; the database decides it from feature access.
  const [overview, identitySwitch] = await Promise.all([readEmployeeList(mode), rosterSwitchView(mode)])
  if ("error" in overview && overview.status === 403) notFound()
  if ("error" in overview && overview.status === 401) return <PortalEntry feature={employeeMaintenanceFeature} database hosted={hosted} />

  // 卡機名單查核 and 發信紀錄 link here to open an employee or search a name, with the back button returning to them.
  const { employee, q, from } = await searchParams
  const returnTo = from === "punch-roster" ? punchRosterFeature : from === "email-log" ? emailLogFeature : null
  const employeeId = typeof employee === "string" && /^[1-9][0-9]{0,9}$/.test(employee) && Number(employee) <= 2147483647
    ? Number(employee) : undefined
  const query = typeof q === "string" ? q.trim().slice(0, 50) || undefined : undefined

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          <header className={styles.pageHeader}>
            <Button className={styles.back} render={<PortalLink href={returnTo ? `/${returnTo.slug}` : "/"} />}
              aria-label={returnTo ? `返回${returnTo.title}` : "返回工作台"}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={styles.title}>{employeeMaintenanceFeature.title}</h1>
          </header>
          {"error" in overview ? <p className="notice error">{overview.error}</p>
            : <EmployeeMaintenance initial={overview} start={{ employeeId, query }} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
