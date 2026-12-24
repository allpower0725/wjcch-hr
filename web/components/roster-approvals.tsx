import { Button } from "@ui-sdk/react/button"
import { CalendarDays, ClipboardCheck, Send, Table2 } from "lucide-react"
import type { Tone } from "../lib/attendance"
import {
  approvalActionLabels, approvalRoleLabel, approvalStatusLabels, reviewUnitStatusLabels, rosterCaseUnits, rosterInboxHref,
  rosterMonthLabel, type InboxCase, type InboxItem, type ReviewCase, type ReviewInbox, type ReviewMonth,
} from "../lib/roster-approval"
import { ApprovalCardList, type ApprovalBadge, type ApprovalListItem } from "./approval-card-list"
import { ApprovalEvents } from "./approval-events"
import { PortalLink } from "./loading-state"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import type { Fact } from "./message"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const statusTones: Record<string, Tone> = {
  submitted: "notice", effective: "ok", returned: "issue", rejected: "issue", withdrawn: "neutral", superseded: "neutral",
}
const at = (value: string, text: string) => <><time dateTime={value}>{timestamp.format(new Date(value))}</time> {text}</>
const caseTitle = (card: Pick<InboxCase, "sourceUnits" | "unit" | "month">) =>
  `${rosterCaseUnits(card)} · ${rosterMonthLabel(card.month)}班表`
/** A case that a newer one of the unit took the place of asks nothing of anyone any more. */
const statusBadge = (card: InboxCase): ApprovalBadge => card.replaced
  ? { label: approvalStatusLabels.superseded, tone: "neutral" }
  : { label: approvalStatusLabels[card.status] ?? card.status, tone: statusTones[card.status] }
const version = (card: InboxCase) => `第 ${card.version} 版 · 送出者 ${card.submittedBy}`

function waitingItem(item: InboxItem): ApprovalListItem {
  if (item.kind === "unit") {
    return {
      key: `unit-${item.month}-${item.unitId}`,
      href: rosterInboxHref(item),
      Icon: Send,
      title: `${item.unit} · ${rosterMonthLabel(item.month)}班表`,
      badges: [{ label: "可送出", tone: "primary" }],
      meta: [`本批 ${item.batchSize} 人 · 已交件 ${item.received}/${item.total} 人`, at(item.since, "最早交件")],
    }
  }
  return {
    key: `case-${item.caseId}`,
    href: rosterInboxHref(item),
    Icon: CalendarDays,
    title: caseTitle(item),
    badges: [{ label: "待我簽核", tone: "primary" }],
    meta: [version(item), at(item.submittedAt, "送出")],
    warning: item.blockReason,
  }
}

/** 主管簽核's rosters, across every month: what waits on the viewer, the notices and what they handled lately. */
export function RosterApprovals({ inbox }: { inbox: ReviewInbox }) {
  return <>
    <ApprovalCardList id="roster-waiting" title="待我處理" items={inbox.waiting.map(waitingItem)}
      empty="目前沒有待您送出或簽核的班表。" />
    <ApprovalCardList id="roster-notices" title="知會" empty="最近 30 天沒有班表知會。" items={inbox.notices.map((card) => ({
      key: card.caseId,
      href: rosterInboxHref(card),
      Icon: ClipboardCheck,
      title: caseTitle(card),
      badges: [{ label: "院級知會", tone: "notice" }, statusBadge(card)],
      meta: [version(card), at(card.at, "知會")],
    }))} />
    <ApprovalCardList id="roster-recent" title="最近處理" empty="最近 30 天沒有處理過的班表。" items={inbox.recent.map((card) => ({
      key: card.caseId,
      href: rosterInboxHref(card),
      Icon: ClipboardCheck,
      title: caseTitle(card),
      badges: [statusBadge(card)],
      meta: [version(card), at(card.at, card.lastAction ? `我${approvalActionLabels[card.lastAction]}` : "處理")],
      warning: card.status === "submitted" ? card.blockReason : null,
    }))} />
  </>
}

/** A unit's roster for one month as its sender sees it: where the batch stands and the action to send it. */
export function RosterUnitStage({ overview, month }: { overview: ReviewMonth; month: string }) {
  const { unit, stage, people } = overview
  const due = people.filter((person) => person.status !== "leave").length
  const received = people.filter((person) => person.status === "submitted" || person.status === "effective").length
  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="review-stage-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="review-stage-title">{unit.name} · {rosterMonthLabel(month)}班表</h2>
        {stage && <span className={panel.count}>{reviewUnitStatusLabels[stage.status]}</span>}
      </div>
      <p className={styles.meta}>{stage?.canSubmit && stage.batchSize ? `本批 ${stage.batchSize} 人 · ` : ""}
        已交件 {received}/{due} 人{due < people.length && ` · 整月長假 ${people.length - due} 人`}</p>
      {stage?.reason && <p className={styles.warning}>{stage.reason}</p>}
      {stage?.canSubmit && stage.replaces && <p className={styles.meta}>送出後，簽核中的前一份會失效，改由這一份重新簽核。</p>}
      {stage && <div className={styles.actions}>
        {stage.canSubmit && <ApprovalAction
          request={{ action: "aggregate", scope: "unit", unitId: stage.unitId, month, batchKey: stage.batchKey ?? undefined,
            approveOnSubmit: stage.canApproveOnSubmit ? true : undefined }}
          needsHospitalAction={stage.needsHospitalAction} hospitalRecipient={stage.hospitalRecipient}
          subject={stage.batchSize ? `${unit.name} · 本批 ${stage.batchSize} 人` : unit.name}
          facts={[["單位", unit.name], ["班表", rosterMonthLabel(month)], ["人數", stage.batchSize && `本批 ${stage.batchSize} 人`]]} outlined />}
        <Button className={styles.action}
          render={<PortalLink href={`/roster?${new URLSearchParams({ unit: String(unit.id), month, sheet: "1" })}`} />}>
          <Table2 size={18} aria-hidden="true" />全單位排班</Button>
        {stage.caseId && <Button className={styles.action}
          render={<PortalLink href={`/approvals?case=${stage.caseId}`} />}>查看簽核紀錄</Button>}
      </div>}
    </section>
  )
}

/** One unit roster case: its summary with the review actions in turn, then its route and history. */
export function RosterCaseSummary({ detail }: { detail: ReviewCase }) {
  const { position, caseId, canReview } = detail
  const canReturn = detail.canReturn ?? canReview
  const unitCase = detail.workflowMode === "unit"
  const aggregate = detail.workflowMode === "aggregate"
  const hospitalStep = detail.needsHospitalAction
    ? detail.steps.find((step) => step.action === "decide" && step.departmentIds?.includes(1))
    : undefined
  const hospitalRecipient = hospitalStep?.employee ? { employee: hospitalStep.employee, title: hospitalStep.title } : null
  const units = detail.units.map((unit) => unit.name).join("、") || detail.unit
  const facts: Fact[] = [["單位", units], ["班表", rosterMonthLabel(detail.month)]]
  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-case-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="approval-case-title">{units} · {rosterMonthLabel(detail.month)}班表</h2>
        <span className={panel.count}>{approvalStatusLabels[detail.replaced ? "superseded" : detail.status]}</span>
      </div>
      <p className={styles.meta}>第 {detail.version} 版 · {at(detail.submittedAt, "送出")}</p>
      {detail.notice && <p className={styles.meta}>院級知會</p>}
      {detail.initiatedBy && <p className={styles.meta}>發起人 {detail.initiatedBy}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>}
      {detail.submittedBy !== detail.initiatedBy && <p className={styles.meta}>送出者 {detail.submittedBy}</p>}
      {detail.assignee && detail.status === "submitted" && <p className={styles.meta}>目前簽核人 {detail.assignee}</p>}
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {(position !== null && (canReview || canReturn) || detail.canWithdraw) && <div className={styles.actions}>
        {canReview && position !== null && <ApprovalAction request={{ action: "approve", caseId, position, reason: "" }}
          needsHospitalAction={detail.needsHospitalAction} hospitalRecipient={hospitalRecipient} facts={facts} outlined />}
        {canReturn && position !== null && <ApprovalAction request={{ action: "return", caseId, position, reason: "" }} facts={facts} outlined />}
        {!aggregate && !unitCase && canReview && position !== null &&
          <ApprovalAction request={{ action: "reject", caseId, position, reason: "" }} facts={facts} outlined />}
        {detail.canWithdraw && <ApprovalAction request={{ action: "withdraw", caseId }} facts={facts} outlined />}
      </div>}
    </section>
  )
}

export function RosterCaseHistory({ detail }: { detail: ReviewCase }) {
  return <>
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-steps-title">
      <h2 className={styles.title} id="approval-steps-title">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} aggregation={detail.workflowMode === "aggregate" || detail.workflowMode === "unit"} />
    </section>
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-events-title">
      <h2 className={styles.title} id="approval-events-title">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </>
}
