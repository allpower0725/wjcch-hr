import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import { AnimatedMain } from "../../../components/animated-main"
import { LogoutButton } from "../../../components/auth-client"
import { PortalLink } from "../../../components/loading-state"
import { PortalEntry } from "../../../components/portal"
import { ApprovalAction, ApprovalAggregationCard, ApprovalMonthNavigation, ApprovalSteps } from "../../../components/roster-approval-actions"
import { AppShell } from "../../../components/shell"
import { rosterApprovalFeature } from "../../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../../lib/line-test-db"
import { approvalActionLabels, approvalCaseId, approvalRoleLabel, approvalStatusLabels,
  type ApprovalDetail, type ApprovalQueue } from "../../../lib/roster-approval"
import { rosterApproval } from "../../../lib/roster-approval-db"
import { canUseRosterDrafts, isRosterMode } from "../../../lib/roster-db"
import { taipeiDate, validRosterMonth } from "../../../lib/roster-draft"
import panel from "../../../components/roster-workspace.module.css"
import styles from "../../../components/roster-approval.module.css"

export const metadata: Metadata = { title: rosterApprovalFeature.title }
const timestamp = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei",
})

export default async function RosterApprovalsPage({ searchParams }: PageProps<"/roster/approvals">) {
  const mode = lineTestMode(await headers())
  if (!isRosterMode(mode)) notFound()
  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={rosterApprovalFeature} database hosted={hosted} />
  if (!canUseRosterDrafts(mode)) notFound()

  const { case: selected, month: requestedMonth } = await searchParams
  if (selected !== undefined && !approvalCaseId(selected)) notFound()
  if (requestedMonth !== undefined && !validRosterMonth(requestedMonth)) notFound()
  const month = requestedMonth ?? taipeiDate().slice(0, 7)
  const request = selected ? { action: "detail" as const, caseId: selected } : { action: "queue" as const, month }
  const result = await rosterApproval<ApprovalQueue | ApprovalDetail>(mode, request, identity.employee.employeeNo)
    .catch(() => ({ status: 503, error: "暫時無法讀取班表簽核。" }))
  const detailMonth = "month" in result ? result.month : month
  const back = selected ? `/roster/approvals?month=${requestedMonth ?? detailMonth}` : `/roster?view=edit&month=${month}`

  return (
    <AppShell database hosted={hosted} actions={<LogoutButton database />}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={`${panel.workspace} ${styles.workflow}`} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={selected ? "返回主管簽核" : "返回班表"}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>主管簽核</h1>
          </header>
          {!selected && <ApprovalMonthNavigation key={month} month={month} />}
          {"error" in result ? <p className="notice error" role="alert">{result.error}</p>
            : "cards" in result ? <ApprovalList queue={result} month={month} /> : <ApprovalCase detail={result} />}
        </div>
      </AnimatedMain>
    </AppShell>
  )
}

function ApprovalList({ queue, month }: { queue: ApprovalQueue; month: string }) {
  const aggregations = queue.aggregations ?? []
  return (
    <>
      {(aggregations.length > 0 || queue.manager || queue.admin) && <section className={styles.stack} aria-labelledby="aggregation-title">
        <h2 className={styles.title} id="aggregation-title">班表彙整</h2>
        {aggregations.length === 0 && <p>這個月份沒有可彙整的單位。</p>}
        {aggregations.map((aggregation) => <ApprovalAggregationCard key={aggregation.unitId} aggregation={aggregation} />)}
      </section>}
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-inbox-title">
        <div className={styles.heading}>
          <h2 className={styles.title} id="approval-inbox-title">班表待辦與知會</h2>
          <span className={panel.count}>{queue.cards.length} 件</span>
        </div>
        {queue.cards.length === 0 ? <p>這個月份沒有待簽核或知會的班表。</p> : <ul className={styles.items}>
          {queue.cards.map((card) => <li key={card.caseId} className={styles.item}>
            <PortalLink href={`/roster/approvals?month=${month}&case=${card.caseId}`}>{card.unit} · {card.month}</PortalLink>
            <p>{card.notice ? "院級知會" : approvalStatusLabels[card.status]} · 第 {card.version} 版{card.late && " · 逾期送出"}</p>
            {card.blockReason && <p className={styles.warning}>{card.blockReason}</p>}
          </li>)}
        </ul>}
      </section>
    </>
  )
}

function ApprovalCase({ detail }: { detail: ApprovalDetail }) {
  const { position, caseId, canReview } = detail
  const canReturn = detail.canReturn ?? canReview
  const aggregate = detail.workflowMode === "aggregate"
  return (
    <>
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-case-title">
        <div className={styles.heading}>
          <h2 className={styles.title} id="approval-case-title">{detail.unit} · {detail.month}</h2>
          <span className={panel.count}>{approvalStatusLabels[detail.status]}</span>
        </div>
        <p>第 {detail.version} 版 · {timestamp.format(new Date(detail.submittedAt))}
          {detail.late && <span className={styles.warning}> · 逾期送出</span>}</p>
        {detail.initiatedBy && <p>發起人 {detail.initiatedBy}
          {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>}
        {detail.submittedBy !== detail.initiatedBy && <p>送出者 {detail.submittedBy}</p>}
        {detail.assignee && detail.status === "submitted" && <p>目前簽核人 {detail.assignee}</p>}
        {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
        <div className={styles.actions}>
          {canReview && position !== null && <ApprovalAction request={{ action: "approve", caseId, position, reason: "" }}
            needsHospitalAction={detail.needsHospitalAction} />}
          {canReturn && position !== null && <ApprovalAction request={{ action: "return", caseId, position, reason: "" }} />}
          {!aggregate && canReview && position !== null &&
            <ApprovalAction request={{ action: "reject", caseId, position, reason: "" }} />}
          {detail.canWithdraw && <ApprovalAction request={{ action: "withdraw", caseId }} />}
        </div>
      </section>
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-steps-title">
        <h2 className={styles.title} id="approval-steps-title">簽核關卡</h2>
        <ApprovalSteps steps={detail.steps} aggregation={aggregate} />
      </section>
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-days-title">
        <h2 className={styles.title} id="approval-days-title">送出班表（{detail.days.length} 筆）</h2>
        <ul className={styles.items}>
          {detail.days.map((day) => <li key={day.id} className={styles.item}>
            <strong>{day.date} · {day.employee} · {day.shift}</strong>
            {day.times.length > 0 && <p>{day.times.map(([start, end]) => `${start}–${end}`).join("、")}</p>}
            {day.note && <p>{day.note}</p>}
          </li>)}
        </ul>
      </section>
      <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-events-title">
        <h2 className={styles.title} id="approval-events-title">處理紀錄</h2>
        <ul className={styles.items}>
          {detail.events.map((event) => <li key={event.id} className={styles.item}>
            <strong>{approvalActionLabels[event.action]} · {event.actor}</strong>
            <p>{timestamp.format(new Date(event.at))}{event.reason && ` · ${event.reason}`}</p>
          </li>)}
        </ul>
      </section>
    </>
  )
}
