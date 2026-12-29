import type { Metadata } from "next"
import type { ReactNode } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { AnimatedMain } from "../../components/animated-main"
import { ProgressUpdates } from "../../components/approval-progress"
import { ApprovalTypeTabs } from "../../components/approval-type-tabs"
import { CorrectionApprovals, CorrectionReviewCase } from "../../components/correction-approvals"
import { FeatureHeader } from "../../components/feature-header"
import { LeaveApprovals, LeaveReviewCase, type LeaveInbox } from "../../components/leave-approvals"
import { OvertimeApprovals, OvertimeReviewCase, type OvertimeInbox } from "../../components/overtime-approvals"
import { PortalEntry } from "../../components/portal"
import { ProfileApprovals, ProfileReviewCase } from "../../components/profile-approvals"
import { RosterApprovals, RosterCaseHistory, RosterCaseSummary, RosterUnitStage } from "../../components/roster-approvals"
import { RosterReviewSheet } from "../../components/roster-review-sheet"
import { RosterUnitSelect } from "../../components/roster-unit-select"
import { AppShell } from "../../components/shell"
import { rosterApprovalFeature } from "../../lib/features"
import type { CancelCase } from "../../lib/leave-cancellation"
import type { LeaveCase } from "../../lib/leave-request"
import type { SwapCase } from "../../lib/shift-swap"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import type { OvertimeCase } from "../../lib/overtime"
import type { ProfileCase, ProfileInbox } from "../../lib/profile-change"
import type { ApprovalInbox as CorrectionInbox, CorrectionCase, CorrectionFailure, OvertimeCorrectionCase } from "../../lib/punch-correction"
import { approvalCases } from "../../lib/punch-correction-db"
import { readSheetCalendar } from "../../lib/hospital-calendar-db"
import {
  approvalCaseId, approvalStatusLabels, reviewUnitStatusLabels, type ReviewCase, type ReviewInbox, type ReviewMonth,
} from "../../lib/roster-approval"
import { rosterApproval } from "../../lib/roster-approval-db"
import { readUnitRosterProgress } from "../../lib/attention-items-db"
import { offsetMonth } from "../../lib/roster-calendar"
import { withRules, type WithRead } from "../../lib/roster-reminders"
import { canUseRosterDrafts, isRosterMode, rosterSwitchView } from "../../lib/roster-db"
import { taipeiDate, validRosterMonth } from "../../lib/roster-draft"
import type { SheetCalendar } from "../../lib/unit-sheet"
import { Notice } from "../../components/notice"
import panel from "../../components/roster-workspace.module.css"
import styles from "../../components/roster-approval.module.css"

const unavailable = { status: 503, error: "暫時無法讀取班表簽核。" }
const monthUnavailable = { status: 503, error: "暫時無法讀取單位月班表。" }
const rosterList = "/approvals?type=roster"
const correctionsUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取補打卡簽核。" }
const profileUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取個人資料審核。" }
const leaveUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取請假簽核。" }
const overtimeUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取加班簽核。" }
type SharedCase = CorrectionCase | OvertimeCorrectionCase | ProfileCase | LeaveCase | SwapCase | CancelCase | OvertimeCase
const sharedCaseTypes = {
  corrections: ["punch_correction", "overtime_correction"], leave: ["leave", "shift_swap", "leave_cancel"], overtime: ["overtime"],
  profile: ["profile_change"],
} as const satisfies Record<string, readonly SharedCase["type"][]>
type SharedType = keyof typeof sharedCaseTypes
const isSharedType = (type: unknown): type is SharedType => typeof type === "string" && Object.hasOwn(sharedCaseTypes, type)
const sharedUnavailable: Record<SharedType, CorrectionFailure> = {
  corrections: correctionsUnavailable, leave: leaveUnavailable, overtime: overtimeUnavailable, profile: profileUnavailable,
}

export const metadata: Metadata = { title: rosterApprovalFeature.title }

export default async function ApprovalsPage({ searchParams }: PageProps<"/approvals">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()
  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  if (!canUseRosterDrafts(mode)) notFound()
  const { case: caseId, month: requestedMonth, unit, date, type } = await searchParams
  if (type !== undefined && type !== "roster" && !isSharedType(type)) notFound()
  const title = rosterApprovalFeature.title
  const identitySwitch = await rosterSwitchView(mode)
  if (identitySwitch && "error" in identitySwitch) {
    return <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <main id="main-content" className="site-width workspace"><h1>{title}</h1></main>
    </AppShell>
  }

  if (caseId !== undefined && !approvalCaseId(caseId)) notFound()
  if (requestedMonth !== undefined && !validRosterMonth(requestedMonth)) notFound()
  if (unit !== undefined && (typeof unit !== "string" || !/^[1-9][0-9]{0,9}$/.test(unit) || Number(unit) > 2147483647)) notFound()
  const today = taipeiDate()
  const employeeNo = identity.employee.employeeNo
  const signIn = <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  const shell = (back: string, backLabel: string, children: ReactNode, wide = false) => (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page} ${wide ? panel.wide : ""}`} scene="feature">
        <div className={`${panel.workspace} ${styles.workflow}`} data-reveal>
          <FeatureHeader feature={rosterApprovalFeature} back={back} backLabel={backLabel} intro={back === "/"} />
          {children}
        </div>
      </AnimatedMain>
    </AppShell>
  )

  const viewerNo = identitySwitch?.person.employeeNo ?? employeeNo
  const viewerIn = ({ people }: ReviewMonth) => people.find((person) => person.employeeNo === viewerNo)?.employeeId ?? 0

  /** A unit's month with the days 全院行事曆 has for it. */
  const readMonth = async (unitId: number, month: string, caseId?: string) => {
    const [overview, calendar] = await Promise.all([
      rosterApproval<WithRead<ReviewMonth>>(mode, { action: "reviewMonth", unitId, month, ...caseId && { caseId } }, employeeNo).catch(() => monthUnavailable),
      readSheetCalendar(mode, month).catch(() => null),
    ])
    return { overview: "error" in overview ? overview : withRules(overview, month, calendar), calendar }
  }
  /** A unit's month as the sheet of 全單位排班, with where it stands. */
  const sheet = (overview: ReviewMonth, calendar: SheetCalendar | null, month: string, status: string | undefined, statusText: string | undefined, waitingFor?: string) => {
    return <RosterReviewSheet key={`${month}/${overview.unit.id}/${overview.caseId}`} overview={overview} month={month} today={today}
      calendar={calendar} viewerId={viewerIn(overview)}
      status={status} statusText={statusText} waitingFor={waitingFor} />
  }

  // A case a manager opened from the 補打卡, 請假/調班, 加班 or 個人資料 tab; the database decides who may see it, and each
  // tab opens only its own kind.
  if (isSharedType(type) && caseId) {
    const shared = await approvalCases<SharedCase>(mode, { action: "approvalCase", caseId })
      .catch(() => sharedUnavailable[type])
    if ("error" in shared && shared.status === 401) return signIn
    if ("error" in shared && shared.status !== 503) notFound()
    if (!("error" in shared) && !(sharedCaseTypes[type] as readonly string[]).includes(shared.type)) notFound()
    return shell(`/approvals?type=${type}`, `返回${title}`, "error" in shared
      ? <Notice tone="error" role="alert" text={shared.error} /> : reviewCase(shared))
  }

  // A unit roster case, opened from the 班表 list or a 通知信: its summary and actions, the roster it carries and its route.
  if (caseId) {
    const detail = await rosterApproval<ReviewCase>(mode, { action: "reviewCase", caseId }, employeeNo).catch(() => unavailable)
    if ("error" in detail && detail.status === 401) return signIn
    if ("error" in detail && detail.status !== 503) notFound()
    if ("error" in detail) return shell(rosterList, `返回${title}`, <Notice tone="error" role="alert" text={detail.error} />)
    const selected = unit === undefined ? detail.units[0] : detail.units.find((item) => item.id === Number(unit))
    if (unit !== undefined && !selected) notFound()
    const month = detail.month
    const { overview, calendar } = selected ? await readMonth(selected.id, month, caseId) : { overview: null, calendar: null }
    if (overview && "error" in overview && (overview.status === 403 || overview.status === 404)) notFound()
    const status = detail.replaced ? "superseded" : detail.status
    return shell(rosterList, `返回${title}`, <>
      <RosterCaseSummary detail={detail} />
      {selected && detail.units.length > 1 && <section className={`${panel.panel} ${styles.reviewFilters}`} aria-label="案件單位">
        <RosterUnitSelect units={detail.units} selectedId={selected.id} month={month} review caseId={caseId} />
      </section>}
      {overview && ("error" in overview ? <Notice tone="error" role="alert" text={overview.error} />
        : sheet(overview, calendar, month, status, approvalStatusLabels[status], detail.assignee ?? undefined))}
      <RosterCaseHistory detail={detail} />
    </>, true)
  }

  // A unit's roster for one month, opened from a unit ready to send or a 通知信: where its batch stands and the action to
  // send it, then the month with what everyone sent; a case of the unit at the viewer's step shows here as well.
  if (unit !== undefined) {
    const month = requestedMonth ?? offsetMonth(today.slice(0, 7), 1)
    const { overview, calendar } = await readMonth(Number(unit), month)
    if ("error" in overview && overview.status === 401) return signIn
    if ("error" in overview && overview.status !== 503) notFound()
    if ("error" in overview) return shell(rosterList, `返回${title}`, <Notice tone="error" role="alert" text={overview.error} />)
    const assigned = overview.assignedCaseId
      ? await rosterApproval<ReviewCase>(mode, { action: "reviewCase", caseId: overview.assignedCaseId }, employeeNo)
        .catch(() => unavailable)
      : null
    return shell(rosterList, `返回${title}`, <>
      <RosterUnitStage overview={overview} month={month} today={today} viewerId={viewerIn(overview)} />
      {assigned && ("error" in assigned ? <Notice tone="error" role="alert" text={assigned.error} />
        : <RosterCaseSummary detail={assigned} />)}
      {sheet(overview, calendar, month, overview.stage?.status, overview.stage ? reviewUnitStatusLabels[overview.stage.status] : undefined,
        assigned && !("error" in assigned) ? assigned.assignee ?? undefined : undefined)}
      {assigned && !("error" in assigned) && <RosterCaseHistory detail={assigned} />}
    </>, true)
  }

  // The lists of every tab are read together for their counts. Without a choice, the page opens on the first kind with
  // work waiting, in the order 班表, 補打卡, 請假/調班, 加班, 個人資料; a link with only a month, from before rosters were listed
  // across months, opens the 班表 list.
  const plain = requestedMonth === undefined && date === undefined
  const [access, rosterInbox, inbox, leaveInbox, overtimeInbox, profileInbox, progress] = await Promise.all([
    rosterApproval<{ canOpen: boolean }>(mode, { action: "reviewAccess" }, employeeNo).catch(() => unavailable),
    rosterApproval<ReviewInbox>(mode, { action: "reviewInbox" }, employeeNo).catch(() => unavailable),
    approvalCases<CorrectionInbox>(mode, { action: "approvalInbox", type: "punch_correction" }).catch(() => correctionsUnavailable),
    approvalCases<LeaveInbox>(mode, { action: "approvalInbox", type: "leave" }).catch(() => leaveUnavailable),
    approvalCases<OvertimeInbox>(mode, { action: "approvalInbox", type: "overtime" }).catch(() => overtimeUnavailable),
    approvalCases<ProfileInbox>(mode, { action: "approvalInbox", type: "profile_change" }).catch(() => profileUnavailable),
    readUnitRosterProgress(mode),
  ])
  if ([access, rosterInbox, inbox, leaveInbox, overtimeInbox, profileInbox].some((result) => "error" in result && result.status === 401)) return signIn
  if ("error" in access ? access.status === 403 || access.status === 404 : !access.canOpen) notFound()
  const counts = {
    roster: "error" in rosterInbox ? 0 : rosterInbox.waiting.length,
    corrections: "error" in inbox ? 0 : inbox.waiting.length,
    leave: "error" in leaveInbox ? 0 : leaveInbox.waiting.length,
    overtime: "error" in overtimeInbox ? 0 : overtimeInbox.waiting.length,
    profile: "error" in profileInbox ? 0 : profileInbox.waiting.length,
  }
  const fallback = type === undefined && plain && counts.roster === 0
  const current = isSharedType(type) ? type
    : (fallback && (["corrections", "leave", "overtime", "profile"] as const).find((key) => counts[key] > 0)) || "roster"
  const failure = (error: string) => <Notice tone="error" role="alert" text={error} />
  return shell("/", "返回工作台", <>
    <ProgressUpdates card="approvals" fresh={progress.updates} readAt={progress.readAt} />
    <ApprovalTypeTabs current={current} counts={counts} />
    {current === "roster" ? "error" in rosterInbox ? failure(rosterInbox.error) : <RosterApprovals inbox={rosterInbox} />
      : current === "corrections" ? "error" in inbox ? failure(inbox.error) : <CorrectionApprovals inbox={inbox} />
        : current === "leave" ? "error" in leaveInbox ? failure(leaveInbox.error) : <LeaveApprovals inbox={leaveInbox} />
          : current === "overtime" ? "error" in overtimeInbox ? failure(overtimeInbox.error) : <OvertimeApprovals inbox={overtimeInbox} />
            : "error" in profileInbox ? failure(profileInbox.error) : <ProfileApprovals inbox={profileInbox} />}
  </>)
}

function reviewCase(detail: SharedCase) {
  switch (detail.type) {
    case "punch_correction": case "overtime_correction": return <CorrectionReviewCase detail={detail} />
    case "leave": case "shift_swap": case "leave_cancel": return <LeaveReviewCase detail={detail} />
    case "overtime": return <OvertimeReviewCase detail={detail} />
    case "profile_change": return <ProfileReviewCase detail={detail} />
  }
}
