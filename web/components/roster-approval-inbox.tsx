import { approvalInboxTitle, type ReviewYear } from "../lib/roster-approval"
import { PortalLink } from "./loading-state"
import { ApprovalYearNavigation } from "./roster-approval-actions"
import styles from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"

export function ApprovalInbox({ inbox, month, unit }: { inbox: ReviewYear; month: string; unit?: number }) {
  const { year, years, readyUnits, cards } = inbox
  const pending = cards.filter((card) => !card.notice).sort((left, right) =>
    left.month.localeCompare(right.month) || left.submittedAt.localeCompare(right.submittedAt))
  const notices = cards.filter((card) => card.notice)
  const count = readyUnits.length + cards.length

  function caseItem(card: ReviewYear["cards"][number]) {
    return <li key={card.caseId} className={styles.item}>
      <PortalLink href={`/roster/approvals?month=${card.month}&case=${card.caseId}&from=inbox&year=${year}`}>
        {card.sourceUnits.length ? card.sourceUnits.join("、") : card.unit}
      </PortalLink>
      <p><time dateTime={card.month}>{card.month.replace("-", "年")}月</time>
        {" · "}{card.notice ? "院級知會" : "待簽核"} · 第 {card.version} 版{card.late && " · 逾期送出"}</p>
      {card.blockReason && <p className={styles.warning}>{card.blockReason}</p>}
    </li>
  }

  return (
    <section id="approval-inbox" className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-inbox-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="approval-inbox-title">{approvalInboxTitle}</h2>
        <span className={panel.count} role="status">{count} 件</span>
      </div>
      <ApprovalYearNavigation year={year} years={years} month={month} unit={unit} />
      {count === 0 ? <p>{year} 年沒有可送出、待簽核或知會的班表。</p> : <ul className={styles.items}>
        {pending.map(caseItem)}
        {readyUnits.map((ready) => <li key={`${ready.month}-${ready.id}`} className={styles.item}>
          <PortalLink href={`/roster/approvals?month=${ready.month}&unit=${ready.id}&year=${year}#review-stage-title`}>
            {ready.name}
          </PortalLink>
          <p><time dateTime={ready.month}>{ready.month.replace("-", "年")}月</time>
            {" · 可送出"}{ready.received !== undefined && ready.total !== undefined && ` · ${ready.received}/${ready.total} 人已送出`}</p>
        </li>)}
        {notices.map(caseItem)}
      </ul>}
    </section>
  )
}
