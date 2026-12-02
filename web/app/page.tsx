import { headers } from "next/headers"
import { Dashboard, HostedLiffLanding, LineEntry, PortalEntry } from "../components/portal"
import { currentLineTestIdentity, lineTestMode } from "../lib/line-test-db"
import { currentIdentity, demoSubject } from "../lib/prototype-auth"
import { isLocalPrototypeHost } from "../lib/prototype-host"
import { canUseRosterDrafts, isRosterMode, rosterSwitchView } from "../lib/roster-db"
import { rosterApproval } from "../lib/roster-approval-db"

export default async function Home({ searchParams }: PageProps<"/">) {
  const requestHeaders = await headers()
  const host = requestHeaders.get("host")
  const mode = lineTestMode(requestHeaders)
  if (mode) {
    const identity = await currentLineTestIdentity(mode)
    const hosted = mode !== "local"
    const switchView = identity && isRosterMode(mode) ? await rosterSwitchView(mode) : undefined
    const access = identity && canUseRosterDrafts(mode) && !switchView
      ? await rosterApproval<{ canOpen: boolean }>(mode, { action: "reviewAccess" }, identity.employee.employeeNo).catch(() => null)
      : null
    const canReview = switchView ? "person" in switchView && switchView.person.canReview
      : access && "canOpen" in access && access.canOpen
    return identity
      ? <Dashboard identity={identity} database hosted={hosted} showRoster={isRosterMode(mode)}
          identitySwitch={switchView} showIdentitySwitch={canUseRosterDrafts(mode) && identity.employee.role === "admin"}
          showRosterApproval={Boolean(canReview)} />
      : <PortalEntry database hosted={hosted} />
  }
  if (!isLocalPrototypeHost(host)) return <HostedLiffLanding showEntry />

  const { entry, demo } = await searchParams
  if (entry === "line") return <LineEntry scenario={demoSubject(demo) ?? "first"} home />

  const identity = await currentIdentity()
  return identity ? <Dashboard identity={identity} /> : <PortalEntry />
}
