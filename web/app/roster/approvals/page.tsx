import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../../components/animated-main"
import { ApprovalInboxCount } from "../../../components/approval-inbox-count"
import { PortalLink } from "../../../components/loading-state"
import { PortalEntry } from "../../../components/portal"
import { ApprovalAction, ApprovalMonthNavigation, ApprovalSteps } from "../../../components/roster-approval-actions"
import { RosterReviewOverview } from "../../../components/roster-review-overview"
import { RosterUnitSelect } from "../../../components/roster-unit-select"
import { AppShell } from "../../../components/shell"
import { rosterApprovalFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { approvalActionLabels, approvalCaseId, approvalRoleLabel, approvalStatusLabels,
  type ApprovalEvent, type ReviewCase, type ReviewIndex, type ReviewMonth } from "../../../lib/roster-approval"
import { rosterApproval } from "../../../lib/roster-approval-db"
import { offsetMonth } from "../../../lib/roster-calendar"
import { canUseRosterDrafts, isRosterMode, readRosterWorkspace, rosterSwitchView } from "../../../lib/roster-db"
import { taipeiDate, validRosterDate, validRosterMonth } from "../../../lib/roster-draft"
import panel from "../../../components/roster-workspace.module.css"
import styles from "../../../components/roster-approval.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei",
})
const unavailable = { status: 503, error: "暫時無法讀取班表簽核。" }
const noticeLabel = "院級知會"
const inboxTitle = "班表簽核與知會"

export async function generateMetadata({ searchParams }: PageProps<"/roster/approvals">): Promise<Metadata> {
  const { case: caseId, from } = await searchParams
  return { title: approvalCaseId(caseId) && from === "inbox" ? inboxTitle : rosterApprovalFeature.title }
}

export default async function RosterApprovalsPage({ searchParams }: PageProps<"/roster/approvals">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()
  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  if (!canUseRosterDrafts(mode)) notFound()
  const { case: caseId, month: requestedMonth, unit, date, from } = await searchParams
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
  const details = caseId
    ? await rosterApproval<ReviewCase>(mode, { action: "reviewCase", caseId }, employeeNo).catch(() => unavailable)
    : null
  const readHomeWorkspace = () => readRosterWorkspace(mode, employeeNo, null).catch(() => undefined)
  const [list, initialWorkspace] = await Promise.all([
    caseId ? null : rosterApproval<ReviewIndex>(mode, { action: "reviewUnits", month: defaultMonth }, employeeNo).catch(() => unavailable),
    !caseId && unit === undefined ? readHomeWorkspace() : undefined,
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
  const back = caseId ? `/roster/approvals?month=${month}` : "/"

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

function ApprovalInbox({ index: { units, cards }, month }: { index: ReviewIndex; month: string }) {
  const readyUnits = units.filter((unit) => unit.status === "ready")
  const count = readyUnits.length + cards.length

  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-inbox-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="approval-inbox-title">{inboxTitle}</h2>
        <ApprovalInboxCount count={count} />
      </div>
      {count === 0 ? <p>這個月份沒有可送出、待簽核或知會的班表。</p> : <ul className={styles.items}>
        {readyUnits.map((unit) => <li key={`unit-${unit.id}`} className={styles.item}>
          <PortalLink href={`/roster/approvals?month=${month}&unit=${unit.id}#review-stage-title`}>
            {unit.name}
          </PortalLink>
          <p>可送出{Boolean(unit.batchSize) && ` · 本批 ${unit.batchSize} 人`}</p>
        </li>)}
        {cards.map((card) => <li key={card.caseId} className={styles.item}>
          <PortalLink href={`/roster/approvals?month=${month}&case=${card.caseId}&from=inbox`}>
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
        <ul className={styles.items}>
          {groupApprovalEvents(detail.events).map(({ event, approval }) => {
            const singleOperation = approval?.at === event.at
            const label = approval ? (singleOperation ? "送出並核准" : "送出與核准") : approvalActionLabels[event.action]
            return <li key={event.id} className={styles.item}>
              <strong>{label} · {event.actor}</strong>
              {event.operatedBy && <p>由 {event.operatedBy}{event.operatorNo && `（${event.operatorNo}）`} 以 {event.actor} 身分操作</p>}
              <p>{approval && !singleOperation && "送出 "}{timestamp.format(new Date(event.at))}{event.reason && ` · ${event.reason}`}</p>
              {approval && (!singleOperation || approval.reason) && <p>
                {singleOperation ? "核准意見" : `核准 ${timestamp.format(new Date(approval.at))}`}
                {approval.reason && ` · ${approval.reason}`}
              </p>}
            </li>
          })}
        </ul>
      </section>
    </>
  )
}

function groupApprovalEvents(events: ApprovalEvent[]) {
  const entries: { event: ApprovalEvent; approval?: ApprovalEvent }[] = []
  for (const event of events) {
    const previous = entries.at(-1)
    if (previous && !previous.approval && previous.event.action === "submit" && event.action === "approve" &&
        event.actorId !== undefined && previous.event.actorId === event.actorId && previous.event.operatorId === event.operatorId) {
      previous.approval = event
    } else {
      entries.push({ event })
    }
  }
  return entries
}
