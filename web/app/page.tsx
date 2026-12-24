import { headers } from "next/headers"
import { Dashboard, HostedLiffLanding, LineEntry, PortalEntry } from "../components/portal"
import { canOpenEmployeeMaintenance } from "../lib/employee-maintenance-db"
import { readHomeLayout } from "../lib/home-layout-db"
import { readAnnouncements } from "../lib/hospital-calendar-db"
import { currentLineTestIdentity, lineTestMode } from "../lib/line-test-db"
import { currentIdentity, demoSubject } from "../lib/prototype-auth"
import { isLocalPrototypeHost } from "../lib/prototype-host"
import { canOpenMonthlyReport } from "../lib/monthly-report-db"
import { canUseRosterDrafts, isRosterMode, rosterSwitchView } from "../lib/roster-db"
import { rosterApproval } from "../lib/roster-approval-db"
import { canOpenUnitAttendance } from "../lib/unit-attendance-db"

export default async function Home({ searchParams }: PageProps<"/">) {
  const requestHeaders = await headers()
  const host = requestHeaders.get("host")
  const mode = lineTestMode(requestHeaders)
  if (mode) {
    const identity = await currentLineTestIdentity(mode)
    const hosted = mode !== "local"
    const switchView = identity && isRosterMode(mode) ? await rosterSwitchView(mode) : undefined
    const [access, showEmployeeMaintenance, announcements, homeLayout, showUnitAttendance, showMonthlyReport] = await Promise.all([
      identity && canUseRosterDrafts(mode) && !switchView
        ? rosterApproval<{ canOpen: boolean }>(mode, { action: "reviewAccess" }, identity.employee.employeeNo).catch(() => null)
        : null,
      // Feature access follows the actual sign-in, not the identity being switched to.
      identity && canUseRosterDrafts(mode) ? canOpenEmployeeMaintenance(mode) : false,
      identity && isRosterMode(mode) ? readAnnouncements(mode) : undefined,
      // The card order follows the actual sign-in too.
      identity && isRosterMode(mode) ? readHomeLayout(mode) : undefined,
      // 單位出勤 follows the identity being switched to, as its page does.
      identity && isRosterMode(mode) ? canOpenUnitAttendance(mode) : false,
      identity && isRosterMode(mode) ? canOpenMonthlyReport(mode) : false,
    ])
    const canReview = switchView ? "person" in switchView && switchView.person.canReview
      : access && "canOpen" in access && access.canOpen
    return identity
      ? <Dashboard identity={identity} database hosted={hosted} showRoster={isRosterMode(mode)}
          identitySwitch={switchView} showAdminTools={canUseRosterDrafts(mode) && identity.employee.role === "admin"}
          showRosterApproval={Boolean(canReview)} showEmployeeMaintenance={showEmployeeMaintenance}
          showUnitAttendance={showUnitAttendance} showMonthlyReport={showMonthlyReport}
          showAttention={canUseRosterDrafts(mode)}
          announcements={announcements} homeLayout={homeLayout} />
      : <PortalEntry database hosted={hosted} />
  }
  if (!isLocalPrototypeHost(host)) return <HostedLiffLanding showEntry />

  const { entry, demo } = await searchParams
  if (entry === "line") return <LineEntry scenario={demoSubject(demo) ?? "first"} />

  const identity = await currentIdentity()
  return identity ? <Dashboard identity={identity} /> : <PortalEntry />
}
