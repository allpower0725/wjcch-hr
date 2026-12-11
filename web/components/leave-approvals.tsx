import { CalendarMinus, ClipboardCheck } from "lucide-react"
import {
  formatLeaveHours, leaveRangeLabel, leaveStatusLabels, leaveStatusTones, leaveTypeLabels, type LeaveCard, type LeaveCase,
} from "../lib/leave-request"
import { approvalRoleLabel } from "../lib/roster-approval"
import { ApprovalEvents } from "./approval-events"
import { EmptyDayArt } from "./calendar-art"
import { LeaveContent } from "./leave-requests"
import { PortalLink } from "./loading-state"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const noun = "請假簽核"
const descriptions = {
  approve: "核准本關後送到下一關；所有必要簽核完成時請假生效，出勤扣除請假的時段重新判定。",
  return: "退回後，申請人可以修改後重新送出。",
  reject: "駁回後案件結束並保留紀錄，申請人可以另提新申請。",
}

export type LeaveInbox = { waiting: LeaveCard[]; notices: LeaveCard[]; recent: LeaveCard[] }

/** 主管簽核's leave requests: the cases waiting on the viewer, the notices delivered and what they handled lately. */
export function LeaveApprovals({ inbox }: { inbox: LeaveInbox }) {
  return <>
    <CardList id="leave-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的請假。" />
    <CardList id="leave-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有請假知會。" status />
    <CardList id="leave-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的請假。" status />
  </>
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: LeaveCard[]; empty: string; status?: boolean }) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby={id}>
      <div className={styles.heading}>
        <h2 id={id} className={styles.title}>{title}</h2>
        <span className={panel.count}>{cards.length} 件</span>
      </div>
      {cards.length === 0
        ? <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{empty}</p></div>
        : <ul className={styles.items}>{cards.map((card) => <li key={card.caseId} className={styles.item}>
          <span className={styles.itemIcon}>{status ? <ClipboardCheck size={20} aria-hidden="true" /> : <CalendarMinus size={20} aria-hidden="true" />}</span>
          <div className={styles.itemBody}>
            <h3 className={styles.itemTitle}>
              <PortalLink href={`/approvals?type=leave&case=${card.caseId}`}>{card.applicant} {card.employeeNo} · {card.unit}</PortalLink>
            </h3>
            {(status || card.late) && <ul className={styles.badges}>
              {status && <li className={styles.badge} data-tone={leaveStatusTones[card.status]}>{leaveStatusLabels[card.status]}</li>}
              {card.late && <li className={styles.badge} data-tone="neutral">補申請</li>}
            </ul>}
            <p className={styles.itemMeta}>{leaveTypeLabels[card.type]} {formatLeaveHours(card.minutes)} · {leaveRangeLabel(card.startsAt, card.endsAt)}</p>
            <p className={styles.itemMeta}><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</p>
            {card.blockReason && card.status === "submitted" && <p className={styles.warning}>{card.blockReason}</p>}
          </div>
        </li>)}</ul>}
    </section>
  )
}

/** One leave request as someone on its route sees it, with the review actions when it is their turn. */
export function LeaveReviewCase({ detail }: { detail: LeaveCase }) {
  const { caseId, position, leave, applicant } = detail
  const subject = `${applicant.name} ${leaveRangeLabel(leave.startsAt, leave.endsAt)}的${leaveTypeLabels[leave.type]}`
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="leave-review-title">{applicant.name}的請假申請</h2>
        <span className={styles.badge} data-tone={leaveStatusTones[detail.status]}>{leaveStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.approve} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.return} subject={subject} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={descriptions.reject} subject={subject} />}
      </div>}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-content">
      <h2 className={styles.title} id="leave-review-content">申請內容</h2>
      <LeaveContent leave={leave} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="leave-review-steps">
      <h2 className={styles.title} id="leave-review-steps">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="leave-review-events">
      <h2 className={styles.title} id="leave-review-events">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </>
}
