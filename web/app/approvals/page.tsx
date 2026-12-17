import type { Metadata } from "next"
import type { ReactNode } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../components/animated-main"
import { ApprovalEvents } from "../../components/approval-events"
import { ApprovalTypeTabs } from "../../components/approval-type-tabs"
import { CorrectionApprovals, CorrectionReviewCase } from "../../components/correction-approvals"
import { LeaveApprovals, LeaveReviewCase, type LeaveInbox } from "../../components/leave-approvals"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { ProfileApprovals, ProfileReviewCase } from "../../components/profile-approvals"
import { ApprovalAction, ApprovalMonthNavigation, ApprovalSteps } from "../../components/roster-approval-actions"
import { RosterReviewOverview } from "../../components/roster-review-overview"
import { RosterUnitSelect } from "../../components/roster-unit-select"
import { AppShell } from "../../components/shell"
import { rosterApprovalFeature } from "../../lib/features"
import type { LeaveCase } from "../../lib/leave-request"
import type { SwapCase } from "../../lib/shift-swap"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import type { ProfileCase, ProfileInbox } from "../../lib/profile-change"
import type { ApprovalInbox as CorrectionInbox, CorrectionCase, CorrectionFailure } from "../../lib/punch-correction"
import { approvalCases } from "../../lib/punch-correction-db"
import { approvalCaseId, approvalRoleLabel, approvalStatusLabels, type ReviewCase, type ReviewIndex, type ReviewMonth } from "../../lib/roster-approval"
import { rosterApproval } from "../../lib/roster-approval-db"
import { offsetMonth } from "../../lib/roster-calendar"
import { canUseRosterDrafts, isRosterMode, readRosterWorkspace, rosterSwitchView, type RosterMode } from "../../lib/roster-db"
import { taipeiDate, validRosterDate, validRosterMonth } from "../../lib/roster-draft"
import panel from "../../components/roster-workspace.module.css"
import styles from "../../components/roster-approval.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei",
})
const unavailable = { status: 503, error: "暫時無法讀取班表簽核。" }
const noticeLabel = "院級知會"
const inboxTitle = "班表簽核與知會"
const correctionsUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取補打卡簽核。" }
const profileUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取個人資料審核。" }
const leaveUnavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取請假簽核。" }
type SharedCase = CorrectionCase | ProfileCase | LeaveCase | SwapCase
type SharedType = "corrections" | "leave" | "profile"
const sharedCaseTypes = { corrections: ["punch_correction"], leave: ["leave", "shift_swap"], profile: ["profile_change"] } as const
const sharedUnavailable = { corrections: correctionsUnavailable, leave: leaveUnavailable, profile: profileUnavailable }

/** What waits on the viewer in a month of rosters: units ready to send and cases at their step, not notices. */
const rosterWaiting = (index: ReviewIndex) =>
  index.units.filter((unit) => unit.status === "ready").length +
  index.cards.filter((card) => !card.notice && card.status === "submitted").length

export async function generateMetadata({ searchParams }: PageProps<"/approvals">): Promise<Metadata> {
  const { case: caseId, from } = await searchParams
  return { title: approvalCaseId(caseId) && from === "inbox" ? inboxTitle : rosterApprovalFeature.title }
}

export default async function ApprovalsPage({ searchParams }: PageProps<"/approvals">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()
  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  if (!canUseRosterDrafts(mode)) notFound()
  const { case: caseId, month: requestedMonth, unit, date, from, type } = await searchParams
  if (type !== undefined && type !== "roster" && type !== "corrections" && type !== "leave" && type !== "profile") notFound()
  const fromInbox = approvalCaseId(caseId) && from === "inbox"
  const title = fromInbox ? inboxTitle : rosterApprovalFeature.title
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
  const defaultMonth = requestedMonth ?? offsetMonth(today.slice(0, 7), 1)
  const employeeNo = identity.employee.employeeNo
  const readIndex = () => rosterApproval<ReviewIndex>(mode, { action: "reviewUnits", month: defaultMonth }, employeeNo).catch(() => unavailable)
  const shell = (back: string, backLabel: string, children: ReactNode) => (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={`${panel.workspace} ${styles.workflow}`} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={backLabel}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>{rosterApprovalFeature.title}</h1>
          </header>
          {children}
        </div>
      </AnimatedMain>
    </AppShell>
  )

  // A case a manager opened from the 補打卡, 請假/調班 or 個人資料 tab; the database decides who may see it, and each tab
  // opens only its own kind.
  if ((type === "corrections" || type === "leave" || type === "profile") && caseId) {
    const shared = await approvalCases<SharedCase>(mode, { action: "approvalCase", caseId })
      .catch(() => sharedUnavailable[type as SharedType])
    if ("error" in shared && shared.status === 401) return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
    if ("error" in shared && shared.status !== 503) notFound()
    if (!("error" in shared) && !(sharedCaseTypes[type as SharedType] as readonly string[]).includes(shared.type)) notFound()
    return shell(`/approvals?type=${type}`, `返回${rosterApprovalFeature.title}`, "error" in shared
      ? <p className="notice error" role="alert">{shared.error}</p>
      : shared.type === "punch_correction" ? <CorrectionReviewCase detail={shared} />
        : shared.type === "leave" || shared.type === "shift_swap" ? <LeaveReviewCase detail={shared} /> : <ProfileReviewCase detail={shared} />)
  }

  // Without a choice, the page opens on the first kind with work waiting, in the order 班表, 補打卡, 請假/調班, 個人資料.
  const plain = !caseId && requestedMonth === undefined && unit === undefined && date === undefined
  const [indexFirst, inbox, leaveInbox, profileInbox] =
    type === "corrections" || type === "leave" || type === "profile" || (type === undefined && plain)
      ? await Promise.all([
        readIndex(),
        approvalCases<CorrectionInbox>(mode, { action: "approvalInbox", type: "punch_correction" }).catch(() => correctionsUnavailable),
        approvalCases<LeaveInbox>(mode, { action: "approvalInbox", type: "leave" }).catch(() => leaveUnavailable),
        approvalCases<ProfileInbox>(mode, { action: "approvalInbox", type: "profile_change" }).catch(() => profileUnavailable),
      ])
      : [undefined, undefined, undefined, undefined]
  if (indexFirst && ("error" in indexFirst ? indexFirst.status === 403 || indexFirst.status === 404 : !indexFirst.canOpen)) notFound()
  if ([inbox, leaveInbox, profileInbox].some((result) => result && "error" in result && result.status === 401)) {
    return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  }
  const counts = {
    roster: indexFirst && !("error" in indexFirst) ? rosterWaiting(indexFirst) : 0,
    corrections: inbox && !("error" in inbox) ? inbox.waiting.length : 0,
    leave: leaveInbox && !("error" in leaveInbox) ? leaveInbox.waiting.length : 0,
    profile: profileInbox && !("error" in profileInbox) ? profileInbox.waiting.length : 0,
  }
  const fallback = type === undefined && plain && counts.roster === 0
  if (type === "corrections" || (fallback && counts.corrections > 0)) {
    return shell("/", "返回工作台", <>
      <ApprovalTypeTabs current="corrections" counts={counts} />
      {inbox && "error" in inbox ? <p className="notice error" role="alert">{inbox.error}</p>
        : inbox && <CorrectionApprovals inbox={inbox} />}
    </>)
  }
  if (type === "leave" || (fallback && counts.leave > 0)) {
    return shell("/", "返回工作台", <>
      <ApprovalTypeTabs current="leave" counts={counts} />
      {leaveInbox && "error" in leaveInbox ? <p className="notice error" role="alert">{leaveInbox.error}</p>
        : leaveInbox && <LeaveApprovals inbox={leaveInbox} />}
    </>)
  }
  if (type === "profile" || (fallback && counts.profile > 0)) {
    return shell("/", "返回工作台", <>
      <ApprovalTypeTabs current="profile" counts={counts} />
      {profileInbox && "error" in profileInbox ? <p className="notice error" role="alert">{profileInbox.error}</p>
        : profileInbox && <ProfileApprovals inbox={profileInbox} />}
    </>)
  }

  const details = caseId
    ? await rosterApproval<ReviewCase>(mode, { action: "reviewCase", caseId }, employeeNo).catch(() => unavailable)
    : null
  const readHomeWorkspace = () => readRosterWorkspace(mode, employeeNo, null).catch(() => undefined)
  const [list, initialWorkspace, correctionsWaiting, leaveWaiting, profileWaiting] = await Promise.all([
    caseId ? null : indexFirst ?? readIndex(),
    !caseId && unit === undefined ? readHomeWorkspace() : undefined,
    caseId ? 0 : inbox ? counts.corrections : waitingCount(mode, "punch_correction"),
    caseId ? 0 : leaveInbox ? counts.leave : waitingCount(mode, "leave"),
    caseId ? 0 : profileInbox ? counts.profile : waitingCount(mode, "profile_change"),
  ])
  if ((list && ("error" in list ? list.status === 403 || list.status === 404 : !list.canOpen)) ||
      (details && "error" in details && (details.status === 403 || details.status === 404))) notFound()

  const detail = details && !("error" in details) ? details : null
  const index = list && !("error" in list) ? list : null
  const month = detail?.month ?? defaultMonth
  const units = detail?.units ?? index?.units ?? []
  const requestedUnit = unit === undefined ? undefined : units.find((item) => item.id === Number(unit))
  if (detail && unit !== undefined && !requestedUnit) notFound()
  const homeWorkspace = !caseId && !requestedUnit && units.length > 0
    ? unit === undefined ? initialWorkspace : await readHomeWorkspace()
    : undefined
  const selected = requestedUnit ?? units.find((item) => item.id === homeWorkspace?.selectedUnitId) ?? units[0]
  const initialDate = validRosterDate(date) && date.startsWith(`${month}-`) ? date
    : today.startsWith(`${month}-`) ? today : `${month}-01`
  const overview = selected
    ? await rosterApproval<ReviewMonth>(mode, { action: "reviewMonth", unitId: selected.id, month, caseId }, employeeNo)
      .catch(() => ({ status: 503, error: "暫時無法讀取單位月班表。" }))
    : null
  if (overview && "error" in overview && (overview.status === 403 || overview.status === 404)) notFound()
  const assignedCaseId = overview && !("error" in overview) ? overview.assignedCaseId : null
  const assigned = assignedCaseId
    ? await rosterApproval<ReviewCase>(mode, { action: "reviewCase", caseId: assignedCaseId }, employeeNo).catch(() => unavailable)
    : null
  const shownCase = detail ?? (assigned && !("error" in assigned) ? assigned : null)
  const error = [details, list, overview, assigned].find((result) => result && "error" in result)
  const back = caseId ? `/approvals?month=${month}` : "/"

  return (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={`${panel.workspace} ${styles.workflow}`} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={caseId ? `返回${rosterApprovalFeature.title}` : "返回工作台"}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>{title}</h1>
          </header>
          {!caseId && <ApprovalTypeTabs current="roster" counts={{
            roster: index ? rosterWaiting(index) : 0,
            corrections: correctionsWaiting,
            leave: leaveWaiting,
            profile: profileWaiting,
          }} />}
          {!fromInbox && (selected || !caseId) && <section className={`${panel.panel} ${styles.reviewFilters}`} aria-label="班表簽核篩選">
            {selected && <RosterUnitSelect units={units} selectedId={selected.id} month={month} date={initialDate} review caseId={caseId} />}
            {!caseId ? <ApprovalMonthNavigation key={month} month={month} unitId={selected?.id} />
              : <p className={styles.caseMonth}><strong className={panel.label}>班表月份</strong><time dateTime={month}>{month.replace("-", "年")}月</time></p>}
          </section>}
          {error && "error" in error && <p className="notice error" role="alert">{error.error}</p>}
          {index && !selected && <p className={`${panel.panel} ${styles.meta}`}>這個月份沒有您需要送出或簽核的單位。</p>}
          {overview && !("error" in overview) && <RosterReviewOverview
            key={`${month}/${overview.unit.id}/${caseId ?? ""}`} overview={overview} initialDate={initialDate} month={month} today={today} />}
          {shownCase && <ApprovalCase detail={shownCase} showSummary={!fromInbox} />}
          {index && <ApprovalInbox index={index} month={month} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}

/** How many cases of a kind wait on the viewer, for its tab; none when they cannot be read. */
async function waitingCount(mode: RosterMode, type: "punch_correction" | "leave" | "profile_change") {
  const inbox = await approvalCases<{ waiting: unknown[] }>(mode, { action: "approvalInbox", type }).catch(() => null)
  return inbox && !("error" in inbox) ? inbox.waiting.length : 0
}

function ApprovalInbox({ index: { units, cards }, month }: { index: ReviewIndex; month: string }) {
  const readyUnits = units.filter((unit) => unit.status === "ready")
  const count = readyUnits.length + cards.length

  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-inbox-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="approval-inbox-title">{inboxTitle}</h2>
        <span className={panel.count}>{count} 件</span>
      </div>
      {count === 0 ? <p>這個月份沒有可送出、待簽核或知會的班表。</p> : <ul className={styles.items}>
        {readyUnits.map((unit) => <li key={`unit-${unit.id}`} className={styles.item}>
          <PortalLink href={`/approvals?month=${month}&unit=${unit.id}#review-stage-title`}>
            {unit.name}
          </PortalLink>
          <p>可送出{Boolean(unit.batchSize) && ` · 本批 ${unit.batchSize} 人`}</p>
        </li>)}
        {cards.map((card) => <li key={card.caseId} className={styles.item}>
          <PortalLink href={`/approvals?month=${month}&case=${card.caseId}&from=inbox`}>
            {card.sourceUnits.length ? card.sourceUnits.join("、") : card.unit}
          </PortalLink>
          <p>第 {card.version} 版{card.notice ? ` · ${noticeLabel}` : card.status === "submitted"
            ? "待您簽核 · 尚未生效" : ` · ${approvalStatusLabels[card.status]}`}
            {card.late && " · 逾期送出"}</p>
          {card.blockReason && <p className={styles.warning}>{card.blockReason}</p>}
        </li>)}
      </ul>}
    </section>
  )
}

function ApprovalCase({ detail, showSummary }: { detail: ReviewCase; showSummary: boolean }) {
  const { position, caseId, canReview } = detail
  const canReturn = detail.canReturn ?? canReview
  const unitCase = detail.workflowMode === "unit"
  const aggregate = detail.workflowMode === "aggregate"
  const hospitalStep = detail.needsHospitalAction
    ? detail.steps.find((step) => step.action === "decide" && step.departmentIds?.includes(1))
    : undefined
  const hospitalRecipient = hospitalStep?.employee ? { employee: hospitalStep.employee, title: hospitalStep.title } : null
  const actions = (position !== null && (canReview || canReturn) || detail.canWithdraw) ? (
    <div className={styles.actions}>
      {canReview && position !== null && <ApprovalAction request={{ action: "approve", caseId, position, reason: "" }}
        needsHospitalAction={detail.needsHospitalAction} hospitalRecipient={hospitalRecipient} outlined={!showSummary} />}
      {canReturn && position !== null && <ApprovalAction request={{ action: "return", caseId, position, reason: "" }}
        outlined={!showSummary} />}
      {!aggregate && !unitCase && canReview && position !== null &&
        <ApprovalAction request={{ action: "reject", caseId, position, reason: "" }} />}
      {detail.canWithdraw && <ApprovalAction request={{ action: "withdraw", caseId }} />}
    </div>
  ) : null
  return (
    <>
      {showSummary && <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-case-title">
        <div className={styles.heading}>
          <h2 className={styles.title} id="approval-case-title">{unitCase ? `${detail.unit}班表簽核` : `簽核案件 · ${detail.month}`}</h2>
          <span className={panel.count}>{approvalStatusLabels[detail.status]}</span>
        </div>
        <p>第 {detail.version} 版 · {timestamp.format(new Date(detail.submittedAt))}
          {detail.late && <span className={styles.warning}> · 逾期送出</span>}</p>
        {detail.notice && <p>{noticeLabel}</p>}
        {detail.initiatedBy && <p>發起人 {detail.initiatedBy}
          {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>}
        {detail.submittedBy !== detail.initiatedBy && <p>送出者 {detail.submittedBy}</p>}
        {detail.assignee && detail.status === "submitted" && <p>目前簽核人 {detail.assignee}</p>}
        {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
        {actions}
      </section>}
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-steps-title">
        <h2 className={styles.title} id="approval-steps-title">簽核關卡</h2>
        <ApprovalSteps steps={detail.steps} aggregation={aggregate || unitCase} />
        {!showSummary && actions}
      </section>
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-events-title">
        <h2 className={styles.title} id="approval-events-title">處理紀錄</h2>
        <ApprovalEvents events={detail.events} />
      </section>
    </>
  )
}
