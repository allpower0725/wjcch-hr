import { ClipboardCheck, Fingerprint } from "lucide-react"
import { dayLabel, shiftName } from "../lib/attendance"
import {
  correctionEndLabels, correctionStatusLabels, correctionStatusTones, requestedEnd, type ApprovalInbox, type CorrectionCard,
  type CorrectionCase,
} from "../lib/punch-correction"
import { approvalRoleLabel } from "../lib/roster-approval"
import { ApprovalEvents } from "./approval-events"
import { EmptyDayArt } from "./calendar-art"
import { PortalLink } from "./loading-state"
import { CorrectionContent } from "./punch-corrections"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const noun = "補打卡簽核"
const descriptions = {
  approve: "核准本關後送到下一關；所有必要簽核完成時補打卡生效，出勤依補打卡時間重新判定。",
  return: "退回後，申請人可以修改後重新送出，申請的上下班也會重新列入需補打卡的班次。",
  reject: "駁回後案件結束並保留紀錄，申請人可以另提新申請。",
}

const asked = (card: Pick<CorrectionCard, "shift" | "inAt" | "outAt" | "date">) =>
  (["in", "out"] as const).flatMap((end) => {
    const at = end === "in" ? card.inAt : card.outAt
    return at ? [requestedEnd(end, card.shift[end], at, card.date)] : []
  })

/** 主管簽核's punch corrections: the cases waiting on the viewer, the notices delivered and what they handled lately. */
export function CorrectionApprovals({ inbox }: { inbox: ApprovalInbox }) {
  return <>
    <CardList id="corrections-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的補打卡。" />
    <CardList id="corrections-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有補打卡知會。" status />
    <CardList id="corrections-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的補打卡。" status />
  </>
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: CorrectionCard[]; empty: string; status?: boolean }) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby={id}>
      <div className={styles.heading}>
        <h2 id={id} className={styles.title}>{title}</h2>
        <span className={panel.count}>{cards.length} 件</span>
      </div>
      {cards.length === 0
        ? <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{empty}</p></div>
        : <ul className={styles.items}>{cards.map((card) => <li key={card.caseId} className={styles.item}>
          <span className={styles.itemIcon}>{status ? <ClipboardCheck size={20} aria-hidden="true" /> : <Fingerprint size={20} aria-hidden="true" />}</span>
          <div className={styles.itemBody}>
            <h3 className={styles.itemTitle}>
              <PortalLink href={`/approvals?type=corrections&case=${card.caseId}`}>{card.applicant} {card.employeeNo} · {card.unit}</PortalLink>
            </h3>
            {status && <ul className={styles.badges}>
              <li className={styles.badge} data-tone={correctionStatusTones[card.status]}>{correctionStatusLabels[card.status]}</li>
            </ul>}
            <p className={styles.itemMeta}>{dayLabel(card.date)} {shiftName(card.shift)} · {asked(card).join("、")}</p>
            <p className={styles.itemMeta}><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</p>
            {card.blockReason && card.status === "submitted" && <p className={styles.warning}>{card.blockReason}</p>}
          </div>
        </li>)}</ul>}
    </section>
  )
}

/** One punch correction as someone on its route sees it, with the review actions when it is their turn. */
export function CorrectionReviewCase({ detail }: { detail: CorrectionCase }) {
  const { caseId, position, correction, applicant } = detail
  const subject = `${applicant.name} ${dayLabel(correction.date)}的${(["in", "out"] as const)
    .filter((end) => (end === "in" ? correction.inAt : correction.outAt)).map((end) => correctionEndLabels[end]).join("與")}補打卡`
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="correction-review-title">{applicant.name}的補打卡申請</h2>
        <span className={styles.badge} data-tone={correctionStatusTones[detail.status]}>{correctionStatusLabels[detail.status]}</span>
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
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-review-content">
      <h2 className={styles.title} id="correction-review-content">申請內容</h2>
      <CorrectionContent correction={correction} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="correction-review-steps">
      <h2 className={styles.title} id="correction-review-steps">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="correction-review-events">
      <h2 className={styles.title} id="correction-review-events">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </>
}
