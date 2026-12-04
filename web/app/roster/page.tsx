import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../components/animated-main"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { RosterDraftEditor } from "../../components/roster-draft-editor"
import { AppShell } from "../../components/shell"
import { rosterFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { canUseRosterDrafts, isRosterMode, readRosterWorkspace, rosterSwitchView } from "../../lib/roster-db"
import { readRosterDraft, readRosterUnitView } from "../../lib/roster-draft-db"
import type { ApprovalState } from "../../lib/roster-approval"
import { rosterApproval } from "../../lib/roster-approval-db"
import { offsetMonth } from "../../lib/roster-calendar"
import { taipeiDate, validRosterDate, validRosterMonth } from "../../lib/roster-draft"
import type { RosterPeopleScope } from "../../lib/roster-view"
import styles from "../../components/roster-workspace.module.css"

export const metadata: Metadata = { title: rosterFeature.title }

export default async function RosterPage({ searchParams }: PageProps<"/roster">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={rosterFeature} database hosted={hosted} />
  const identitySwitch = await rosterSwitchView(mode)
  if (identitySwitch && "error" in identitySwitch) {
    return <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <main id="main-content" className="site-width workspace"><h1>我的班表</h1></main>
    </AppShell>
  }

  const { unit, month: requestedMonth, date, view, overview, person, people: peopleParam } = await searchParams
  if (requestedMonth !== undefined && !validRosterMonth(requestedMonth)) notFound()
  let unitId: number | null = null
  if (unit !== undefined) {
    if (typeof unit !== "string" || !/^[1-9][0-9]{0,9}$/.test(unit)) notFound()
    unitId = Number(unit)
    if (unitId > 2147483647) notFound()
  }

  const roster = await readRosterWorkspace(mode, identity.employee.employeeNo, unitId)
  if (!roster) return <PortalEntry feature={rosterFeature} database hosted={hosted} />

  const selected = roster.units.find((item) => item.id === roster.selectedUnitId)
  if (unitId !== null && !selected) notFound()
  const today = taipeiDate()
  const currentMonth = today.slice(0, 7)
  const initialView = view === "edit" || view === "week" ? view : "month"
  const month = requestedMonth ?? (initialView === "edit" ? offsetMonth(currentMonth, 1) : currentMonth)
  const initialDate = validRosterDate(date) && date.startsWith(month + "-") ? date
    : today.startsWith(month + "-") ? today : month + "-01"
  const initialPerson = typeof person === "string" && /^[1-9][0-9]{0,9}$/.test(person) ? Number(person) : undefined
  // People who only see themselves can switch the overview to their whole unit, read-only.
  const ownOnly = roster.people.length === 1 && roster.people[0].employeeId === roster.viewerId
  const peopleScope: RosterPeopleScope | undefined = ownOnly ? peopleParam === "unit" ? "unit" : "self" : undefined
  const [draft, result, unitView] = selected && canUseRosterDrafts(mode)
    ? await Promise.all([
      readRosterDraft(mode, identity.employee.employeeNo, selected.id, month),
      rosterApproval<ApprovalState>(mode, { action: "state", unitId: selected.id, month }, identity.employee.employeeNo)
        .catch(() => ({ status: 503, error: "暫時無法讀取班表送出進度。" })),
      peopleScope === "unit" ? readRosterUnitView(mode, identity.employee.employeeNo, selected.id, month).catch(() => undefined)
        : undefined,
    ]) : []
  const approval = result && !("error" in result) ? result : undefined
  const back = (
    <Button className={styles.back} render={<PortalLink href="/" />} aria-label="返回工作台">
      <ArrowLeft size={22} aria-hidden="true" />
    </Button>
  )

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${styles.page}`} scene="feature">
        <div className={styles.workspace} data-reveal>
          {selected ? (
            <RosterDraftEditor key={`${identitySwitch?.switchId ?? "self"}/${selected.id}/${month}/${initialDate}`}
              unit={selected} units={roster.units} month={month} today={today} back={back} people={roster.people}
              viewerId={roster.viewerId} draft={draft} approval={approval}
              approvalError={result && "error" in result ? result.error : undefined}
              initialDate={initialDate} initialView={initialView} initialPerson={initialPerson}
              monthExplicit={requestedMonth !== undefined} initialOverview={initialView === "week" || overview === "week" ? "week" : "month"}
              peopleScope={peopleScope} unitView={unitView} />
          ) : <>
            <header className={styles.pageHeader}>{back}<h1 className={styles.title}>我的班表</h1></header>
            <p className={styles.panel}>目前沒有可排班的單位。</p>
          </>}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}
