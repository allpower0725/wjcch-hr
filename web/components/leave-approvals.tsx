import { ArrowLeftRight, CalendarMinus, CalendarX2, ClipboardCheck } from "lucide-react"
import { dayLabel, monthLabel } from "../lib/attendance"
import { cancelPeriods, type CancelCard, type CancelCase } from "../lib/leave-cancellation"
import {
  formatLeaveHours, leaveAmountLabel, leavePeriodLabel, leaveStatusLabels, leaveStatusTones, leaveTypeLabels, type LeaveCard, type LeaveCase,
} from "../lib/leave-request"
import { blockText } from "../lib/punch-correction"
import { approvalRoleLabel } from "../lib/roster-approval"
import { begunShifts, monthHoursRow, monthHoursText, swapTitle, type MonthHours, type SwapCard, type SwapCase } from "../lib/shift-swap"
import { ApprovalEvents } from "./approval-events"
import { ApprovalCardList, type ApprovalBadge } from "./approval-card-list"
import { CancelContent } from "./leave-cancellation"
import { LeaveContent } from "./leave-requests"
import look from "./leave-requests.module.css"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import { SwapContent } from "./shift-swaps"
import type { Fact } from "./message"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const descriptions = {
  leave: {
    approve: "核准本關後送到下一關；所有必要簽核完成時**請假生效**，出勤扣除請假的時段重新判定。",
    approveCover: "核准本關後送到下一關；所有必要簽核完成時**請假生效**，各代班人接下所代的班次，產生新的生效班表。",
    approveLong: "核准本關後送到下一關；所有必要簽核完成時**長假生效**，期間不再排班，已排的班算請假。",
    approveLongCover: "核准本關後送到下一關；所有必要簽核完成時**長假生效**，期間不再排班，已排的班算請假，由代班人接下所代的班次。",
    return: "退回後，申請人可以**修改後重新送出**。",
    reject: "駁回後**案件結束**並保留紀錄，申請人可以另提新申請。",
  },
  swap: {
    approve: "核准本關後送到下一關；所有必要簽核完成時**兩人的班互換**，產生新的生效班表。",
    returnSwap: "退回後，申請人可以**修改後重新送出**，對象同仁需要再確認一次。",
    approveOwn: "核准本關後送到下一關；所有必要簽核完成時，**班改到新的日期**，產生新的生效班表。",
    return: "退回後，申請人可以**修改後重新送出**。",
    reject: "駁回後**案件結束**並保留紀錄，申請人可以另提新申請。",
  },
  cancel: {
    approve: "核准本關後送到下一關；所有必要簽核完成時**銷假生效**，取消的日子恢復原本的班表。",
    approveCover: "核准本關後送到下一關；所有必要簽核完成時**銷假生效**，取消的日子恢復原本的班表，代班人的班表恢復成代班前。",
    return: "退回後，申請人可以**修改後重新送出**；原請假照常有效。",
    reject: "駁回後**案件結束**並保留紀錄，原請假照常有效，申請人可以另提新申請。",
  },
}

type InboxCard = LeaveCard | SwapCard | CancelCard
export type LeaveInbox = { waiting: InboxCard[]; notices: InboxCard[]; recent: InboxCard[] }

/** 主管簽核's leave requests: the cases waiting on the viewer, the notices delivered and what they handled lately. */
export function LeaveApprovals({ inbox }: { inbox: LeaveInbox }) {
  return <>
    <CardList id="leave-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的請假、調班或銷假。" />
    <CardList id="leave-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有請假、調班或銷假知會。" status />
    <CardList id="leave-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的請假、調班或銷假。" status />
  </>
}

/** What a card asks for: both days of a 調班, the leave, or the leave a 銷假 gives back and what is left of it. */
function cardText(card: InboxCard) {
  if (card.kind === "swap") return swapTitle(card)
  const { before, after } = card.kind === "cancel" ? cancelPeriods(card) : { before: leavePeriodLabel(card), after: "" }
  return `${leaveTypeLabels[card.type]} ${leaveAmountLabel(card)} · ${before}${after && ` → ${after}`}`
    + (card.substitute ? ` · 代班：${card.substitute}` : "")
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: InboxCard[]; empty: string; status?: boolean }) {
  return <ApprovalCardList id={id} title={title} empty={empty} items={cards.map((card) => ({
    key: card.caseId,
    href: `/approvals?type=leave&case=${card.caseId}`,
    Icon: status ? ClipboardCheck : card.kind === "swap" ? ArrowLeftRight : card.kind === "cancel" ? CalendarX2 : CalendarMinus,
    title: `${card.applicant} ${card.employeeNo} · ${card.unit}`,
    badges: [
      ...card.kind === "leave" ? [] : [{ label: card.kind === "swap" ? "調班" : "銷假", tone: "notice" } satisfies ApprovalBadge],
      ...status ? [{ label: leaveStatusLabels[card.status], tone: leaveStatusTones[card.status] } satisfies ApprovalBadge] : [],
      ...card.kind !== "swap" && card.byDay ? [{ label: "長假", tone: "neutral" } satisfies ApprovalBadge] : [],
      ...card.kind === "leave" && card.late ? [{ label: "補申請", tone: "neutral" } satisfies ApprovalBadge] : [],
    ],
    meta: [
      cardText(card),
      <><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</>,
    ],
    warning: card.status === "submitted" ? blockText(card.blockReason) : null,
  }))} />
}

/** What the review shows and says for each kind of case. */
function reviewOf(detail: LeaveCase | SwapCase | CancelCase) {
  const { name } = detail.applicant
  if (detail.type === "shift_swap") {
    const { swap } = detail
    const { returnSwap, approveOwn, ...text } = descriptions.swap
    const content = <SwapContent swap={swap} staffing={detail.staffing} />
    if (!swap.target) return { text, approveText: approveOwn, noun: "調班簽核", title: "調班申請",
      subject: `${name} ${dayLabel(swap.date)}改到 ${dayLabel(swap.targetDate)}的調班`, content,
      facts: [["申請人", name], ["原上班日", dayLabel(swap.date)], ["改到", dayLabel(swap.targetDate)]] as Fact[] }
    return { text: { ...text, return: returnSwap }, approveText: text.approve, noun: "調班簽核", title: "調班申請",
      subject: `${name} ${dayLabel(swap.date)} 與 ${swap.target.name} ${dayLabel(swap.targetDate)}的調班`, content,
      facts: [[name, dayLabel(swap.date)], [swap.target.name, dayLabel(swap.targetDate)]] as Fact[] }
  }
  if (detail.type === "leave_cancel") {
    const { cancel } = detail
    const { before, after } = cancelPeriods(cancel)
    return { text: descriptions.cancel, approveText: descriptions.cancel[cancel.changes.length ? "approveCover" : "approve"],
      noun: "銷假簽核", title: "銷假申請",
      subject: `${name} ${before}的${cancel.type ? leaveTypeLabels[cancel.type] : "請假"}，${cancel.endsAt ? `提前結束為 ${after}` : after}`,
      content: <CancelContent cancel={cancel} />,
      facts: [["申請人", name], ["假別", cancel.type && leaveTypeLabels[cancel.type]], ["原請假", before], ["改為", after]] as Fact[] }
  }
  const { leave } = detail
  const covered = leave.substitutes.length > 0
  return { text: descriptions.leave, noun: "請假簽核", title: "請假申請",
    approveText: leave.byDay ? descriptions.leave[covered ? "approveLongCover" : "approveLong"]
      : descriptions.leave[covered ? "approveCover" : "approve"],
    subject: `${name} ${leavePeriodLabel(leave)}的${leave.type ? leaveTypeLabels[leave.type] : "請假"}`,
    content: <LeaveContent leave={leave} />,
    facts: [["申請人", name], ["假別", leave.type && leaveTypeLabels[leave.type]], ["時間", leavePeriodLabel(leave)],
      [leave.byDay ? "天數" : "時數", leaveAmountLabel(leave)]] as Fact[] }
}

/** What to check before a 調班 or 代班 whose shift has begun is approved: the roster would change after the fact. */
function begunText(detail: LeaveCase | SwapCase | CancelCase) {
  if (detail.status !== "submitted" || detail.type === "leave_cancel") return undefined
  const dates = begunShifts(detail.type === "shift_swap" ? detail.swap.changes : detail.leave.substitutes.map((item) => item.change))
  return dates.length ? `${dates.map(dayLabel).join("、")}的班已經開始或結束，請先確認當天實際由誰上班。` : undefined
}

/** One leave request, 調班 or 銷假 as someone on its route sees it, with the review actions when it is their turn. */
export function LeaveReviewCase({ detail }: { detail: LeaveCase | SwapCase | CancelCase }) {
  const { caseId, position, applicant } = detail
  const { text, approveText, subject, facts, noun, title, content } = reviewOf(detail)
  const begun = begunText(detail)
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="leave-review-title">{applicant.name}的{title}</h2>
        <span className={styles.badge} data-tone={leaveStatusTones[detail.status]}>{leaveStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {begun && detail.canReview && <p className={styles.warning}>{begun}</p>}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={begun ? `**${begun}**${approveText}` : approveText} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} facts={facts} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={text.return} subject={subject} facts={facts} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={text.reject} subject={subject} facts={facts} />}
      </div>}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-content">
      <h2 className={styles.title} id="leave-review-content">申請內容</h2>
      {content}
    </section>
    {detail.hours && detail.hours.length > 0 && <MonthHoursTable hours={detail.hours} />}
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

/** What the case does to each person's worked hours in each month it touches, for the managers on its route. */
function MonthHoursTable({ hours }: { hours: MonthHours[] }) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-hours">
      <h2 className={styles.title} id="leave-review-hours">當月工時</h2>
      <div className={look.hoursScroll} role="region" aria-labelledby="leave-review-hours" tabIndex={0}>
        <table className={look.hoursTable}>
          <thead>
            <tr><th scope="col">人員</th><th scope="col">月份</th><th scope="col">核准前</th><th scope="col">核准後</th>
              <th scope="col">變動</th></tr>
          </thead>
          <tbody>
            {hours.map((item) => {
              const row = monthHoursRow(item)
              return <tr key={`${item.employeeId}-${item.month}`}>
                <th scope="row">{item.employee}</th>
                <td>{monthLabel(item.month)}</td>
                <td>{formatLeaveHours(row.before)}</td>
                <td>{formatLeaveHours(row.after)}</td>
                <td data-change={row.change < 0 ? "down" : row.change > 0 ? "up" : undefined}>{monthHoursText(row.change)}</td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
      <p className={styles.note}>工時為已生效班表的排定工時（同班表頁月結時數）扣除已核准的請假。</p>
      <ul className={look.hoursParts}>
        {hours.map((item) => <li key={`${item.employeeId}-${item.month}`}>
          <strong>{item.employee} {monthLabel(item.month)}</strong>
          <span>排定工時 {formatLeaveHours(item.scheduledBefore)} → {formatLeaveHours(item.scheduledAfter)}</span>
          <span>請假 {formatLeaveHours(item.leaveBefore)} → {formatLeaveHours(item.leaveAfter)}</span>
        </li>)}
      </ul>
    </section>
  )
}
