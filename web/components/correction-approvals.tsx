import { ClipboardCheck, Fingerprint, Timer } from "lucide-react"
import { dayLabel, shiftName } from "../lib/attendance"
import { overtimeDate, overtimePeriod } from "../lib/overtime"
import {
  askedEnds, askedOvertimeEnds, blockText, correctionStatusLabels, correctionStatusTones, endsText, isOvertimeCard, requestedEnds,
  type ApprovalInbox, type CorrectionCase, type OvertimeCorrectionCase,
} from "../lib/punch-correction"
import { approvalRoleLabel } from "../lib/roster-approval"
import { ApprovalEvents } from "./approval-events"
import { ApprovalCardList } from "./approval-card-list"
import { CorrectionContent, Ends, OvertimeCorrectionContent } from "./punch-corrections"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import type { Fact } from "./message"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const noun = "補打卡簽核"
const descriptions = {
  approve: "核准本關後送到下一關；所有必要簽核完成時**補打卡生效**，出勤依補打卡時間重新判定。",
  return: "退回後，申請人可以**修改後重新送出**，申請的上下班也會重新列入需補打卡的班次。",
  reject: "駁回後**案件結束**並保留紀錄，申請人可以另提新申請。",
}
const overtimeDescriptions = {
  approve: "核准本關後送到下一關；所有必要簽核完成時**補打卡生效**，加班依補打卡時間重新認列。",
  return: "退回後，申請人可以**修改後重新送出**，這件加班也會重新列入需補打卡的清單。",
  reject: descriptions.reject,
}

/** 主管簽核's punch corrections, of shifts and of overtime: the cases waiting on the viewer, the notices delivered and what they handled lately. */
export function CorrectionApprovals({ inbox }: { inbox: ApprovalInbox }) {
  return <>
    <CardList id="corrections-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的補打卡。" />
    <CardList id="corrections-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有補打卡知會。" status />
    <CardList id="corrections-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的補打卡。" status />
  </>
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: ApprovalInbox["waiting"]; empty: string; status?: boolean }) {
  return <ApprovalCardList id={id} title={title} empty={empty} items={cards.map((card) => ({
    key: card.caseId,
    href: `/approvals?type=corrections&case=${card.caseId}`,
    Icon: status ? ClipboardCheck : isOvertimeCard(card) ? Timer : Fingerprint,
    title: `${card.applicant} ${card.employeeNo} · ${card.unit}`,
    badges: [
      ...(status ? [{ label: correctionStatusLabels[card.status], tone: correctionStatusTones[card.status] }] : []),
      ...(isOvertimeCard(card) ? [{ label: "加班" }] : []),
    ],
    meta: [
      isOvertimeCard(card)
        ? <>{overtimePeriod(card.overtime.startsAt, card.overtime.endsAt)} · <Ends texts={askedOvertimeEnds(card, card.overtime.startsAt)} separator="、" /></>
        : <>{dayLabel(card.date)} {shiftName(card.shift)} · <Ends texts={requestedEnds(card, card.date)} separator="、" /></>,
      <><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</>,
    ],
    warning: card.status === "submitted" ? blockText(card.blockReason) : null,
  }))} />
}

/** One punch correction as someone on its route sees it, with the review actions when it is their turn. */
export function CorrectionReviewCase({ detail }: { detail: CorrectionCase | OvertimeCorrectionCase }) {
  const { caseId, position, applicant } = detail
  const overtime = detail.type === "overtime_correction"
  const texts = overtime ? overtimeDescriptions : descriptions
  const about = overtime ? `${dayLabel(overtimeDate(detail.correction.overtime.startsAt))}加班` : dayLabel(detail.correction.date)
  const ends = overtime ? [...(detail.correction.inAt ? ["上班"] : []), ...(detail.correction.outAt ? ["下班"] : [])]
    : askedEnds(detail.correction, detail.correction.date).map(({ label }) => label)
  const subject = `${applicant.name} ${about}的${endsText(ends)}補打卡`
  const facts: Fact[] = [["申請人", applicant.name], [overtime ? "加班" : "日期", overtime
    ? overtimePeriod(detail.correction.overtime.startsAt, detail.correction.overtime.endsAt) : dayLabel(detail.correction.date)], ["補打卡", endsText(ends)]]
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="correction-review-title">{applicant.name}的{overtime && "加班"}補打卡申請</h2>
        <span className={styles.badge} data-tone={correctionStatusTones[detail.status]}>{correctionStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={texts.approve} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} facts={facts} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={texts.return} subject={subject} facts={facts} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={texts.reject} subject={subject} facts={facts} />}
      </div>}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-review-content">
      <h2 className={styles.title} id="correction-review-content">申請內容</h2>
      {overtime ? <OvertimeCorrectionContent correction={detail.correction} /> : <CorrectionContent correction={detail.correction} />}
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
