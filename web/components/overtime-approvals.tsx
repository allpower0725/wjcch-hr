import { ClipboardCheck, Timer } from "lucide-react"
import { compensationLabels, formatMinutes, overtimePeriod, type OvertimeCard, type OvertimeCase } from "../lib/overtime"
import { blockText, correctionStatusLabels, correctionStatusTones } from "../lib/punch-correction"
import { approvalRoleLabel } from "../lib/roster-approval"
import { ApprovalCardList, type ApprovalBadge } from "./approval-card-list"
import { OvertimeSections, UsageNotice } from "./overtime-content"
import { ApprovalAction } from "./roster-approval-actions"
import type { Fact } from "./message"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

export type OvertimeInbox = Record<"waiting" | "notices" | "recent", OvertimeCard[]>

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const noun = "加班簽核"
const descriptions = {
  approve: "核准本關後送到下一關；所有必要簽核完成時**加班生效**，時數依打卡認列。",
  return: "退回後，申請人可以**修改後重新送出**。",
  reject: "駁回後**案件結束**並保留紀錄，申請人可以另提新申請。",
}

/** 主管簽核's overtime: the requests waiting on the viewer, the notices delivered and what they handled lately. */
export function OvertimeApprovals({ inbox }: { inbox: OvertimeInbox }) {
  return <>
    <CardList id="overtime-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的加班。" />
    <CardList id="overtime-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有加班知會。" status />
    <CardList id="overtime-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的加班。" status />
  </>
}

function badgesOf(card: OvertimeCard, status?: boolean): ApprovalBadge[] {
  return [
    ...(status ? [{ label: correctionStatusLabels[card.status], tone: correctionStatusTones[card.status] }] : []),
    { label: compensationLabels[card.compensation], tone: "primary" },
    ...(card.late ? [{ label: "事後補申請" }] : []),
    ...(card.overDay || card.overMonth ? [{ label: "超過上限", tone: "notice" as const }] : []),
  ]
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: OvertimeCard[]; empty: string; status?: boolean }) {
  return <ApprovalCardList id={id} title={title} empty={empty} items={cards.map((card) => ({
    key: card.caseId,
    href: `/approvals?type=overtime&case=${card.caseId}`,
    Icon: status ? ClipboardCheck : Timer,
    title: `${card.applicant} ${card.employeeNo} · ${card.unit}`,
    badges: badgesOf(card, status),
    meta: [
      <>{overtimePeriod(card.startsAt, card.endsAt)} · {formatMinutes(card.minutes)}</>,
      <><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</>,
    ],
    warning: card.status === "submitted" ? blockText(card.blockReason) : null,
  }))} />
}

/** One overtime request as someone on its route sees it, with the review actions when it is their turn. */
export function OvertimeReviewCase({ detail }: { detail: OvertimeCase }) {
  const { caseId, position, overtime, applicant, status } = detail
  const subject = `${applicant.name} ${overtimePeriod(overtime.startsAt, overtime.endsAt)}的加班`
  const facts: Fact[] = [["申請人", applicant.name], ["時間", overtimePeriod(overtime.startsAt, overtime.endsAt)],
    ["補償方式", compensationLabels[overtime.compensation]]]
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="overtime-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="overtime-review-title">{applicant.name}的加班申請</h2>
        <span className={styles.badge} data-tone={correctionStatusTones[status]}>{correctionStatusLabels[status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {status === "submitted" && <UsageNotice usage={overtime.usage} />}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.approve} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} facts={facts} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.return} subject={subject} facts={facts} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.reject} subject={subject} facts={facts} />}
      </div>}
    </section>
    <OvertimeSections detail={detail} />
  </>
}
