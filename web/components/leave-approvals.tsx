import { ArrowLeftRight, CalendarMinus, ClipboardCheck } from "lucide-react"
import { dayLabel, monthLabel } from "../lib/attendance"
import {
  formatLeaveHours, leaveRangeLabel, leaveStatusLabels, leaveStatusTones, leaveTypeLabels, type LeaveCard, type LeaveCase,
} from "../lib/leave-request"
import { approvalRoleLabel } from "../lib/roster-approval"
import { monthHoursRow, monthHoursText, type MonthHours, type SwapCard, type SwapCase } from "../lib/shift-swap"
import { ApprovalEvents } from "./approval-events"
import { EmptyDayArt } from "./calendar-art"
import { LeaveContent } from "./leave-requests"
import look from "./leave-requests.module.css"
import { PortalLink } from "./loading-state"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import { SwapContent } from "./shift-swaps"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const descriptions = {
  leave: {
    approve: "核准本關後送到下一關；所有必要簽核完成時請假生效，出勤扣除請假的時段重新判定。",
    approveCover: "核准本關後送到下一關；所有必要簽核完成時請假生效，各代班人接下所代的班次，產生新的生效班表。",
    return: "退回後，申請人可以修改後重新送出。",
    reject: "駁回後案件結束並保留紀錄，申請人可以另提新申請。",
  },
  swap: {
    approve: "核准本關後送到下一關；所有必要簽核完成時兩人的班互換，產生新的生效班表。",
    return: "退回後，申請人可以修改後重新送出，對象同仁需要再確認一次。",
    reject: "駁回後案件結束並保留紀錄，申請人可以另提新申請。",
  },
}

type InboxCard = LeaveCard | SwapCard
export type LeaveInbox = { waiting: InboxCard[]; notices: InboxCard[]; recent: InboxCard[] }

/** 主管簽核's leave requests: the cases waiting on the viewer, the notices delivered and what they handled lately. */
export function LeaveApprovals({ inbox }: { inbox: LeaveInbox }) {
  return <>
    <CardList id="leave-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您簽核的請假或調班。" />
    <CardList id="leave-notices" title="知會" cards={inbox.notices} empty="最近 30 天沒有請假或調班知會。" status />
    <CardList id="leave-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的請假或調班。" status />
  </>
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: InboxCard[]; empty: string; status?: boolean }) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby={id}>
      <div className={styles.heading}>
        <h2 id={id} className={styles.title}>{title}</h2>
        <span className={panel.count}>{cards.length} 件</span>
      </div>
      {cards.length === 0
        ? <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{empty}</p></div>
        : <ul className={styles.items}>{cards.map((card) => <li key={card.caseId} className={styles.item}>
          <span className={styles.itemIcon}>{status ? <ClipboardCheck size={20} aria-hidden="true" />
            : card.kind === "swap" ? <ArrowLeftRight size={20} aria-hidden="true" /> : <CalendarMinus size={20} aria-hidden="true" />}</span>
          <div className={styles.itemBody}>
            <h3 className={styles.itemTitle}>
              <PortalLink href={`/approvals?type=leave&case=${card.caseId}`}>{card.applicant} {card.employeeNo} · {card.unit}</PortalLink>
            </h3>
            {(status || card.kind === "swap" || card.late) && <ul className={styles.badges}>
              {card.kind === "swap" && <li className={styles.badge} data-tone="notice">調班</li>}
              {status && <li className={styles.badge} data-tone={leaveStatusTones[card.status]}>{leaveStatusLabels[card.status]}</li>}
              {card.kind === "leave" && card.late && <li className={styles.badge} data-tone="neutral">補申請</li>}
            </ul>}
            <p className={styles.itemMeta}>{card.kind === "swap"
              ? `調班 ${dayLabel(card.date)} ↔ ${card.target} ${dayLabel(card.targetDate)}`
              : `${leaveTypeLabels[card.type]} ${formatLeaveHours(card.minutes)} · ${leaveRangeLabel(card.startsAt, card.endsAt)}`
                + (card.substitute ? ` · 代班：${card.substitute}` : "")}</p>
            <p className={styles.itemMeta}><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</p>
            {card.blockReason && card.status === "submitted" && <p className={styles.warning}>{card.blockReason}</p>}
          </div>
        </li>)}</ul>}
    </section>
  )
}

/** One leave request or 調班 as someone on its route sees it, with the review actions when it is their turn. */
export function LeaveReviewCase({ detail }: { detail: LeaveCase | SwapCase }) {
  const { caseId, position, applicant } = detail
  const swap = detail.type === "shift_swap"
  const text = swap ? descriptions.swap : descriptions.leave
  const approveText = swap ? descriptions.swap.approve
    : detail.leave.substitutes.length ? descriptions.leave.approveCover : descriptions.leave.approve
  const subject = swap
    ? `${applicant.name} ${dayLabel(detail.swap.date)} 與 ${detail.swap.target.name} ${dayLabel(detail.swap.targetDate)}的調班`
    : `${applicant.name} ${leaveRangeLabel(detail.leave.startsAt, detail.leave.endsAt)}的${detail.leave.type ? leaveTypeLabels[detail.leave.type] : "請假"}`
  const noun = swap ? "調班簽核" : "請假簽核"
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="leave-review-title">{applicant.name}的{swap ? "調班申請" : "請假申請"}</h2>
        <span className={styles.badge} data-tone={leaveStatusTones[detail.status]}>{leaveStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={approveText} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={text.return} subject={subject} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={text.reject} subject={subject} />}
      </div>}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-review-content">
      <h2 className={styles.title} id="leave-review-content">申請內容</h2>
      {swap ? <SwapContent swap={detail.swap} /> : <LeaveContent leave={detail.leave} />}
    </section>
    {detail.hours && <MonthHoursTable hours={detail.hours} />}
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
