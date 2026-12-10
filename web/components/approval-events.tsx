import { approvalActionLabels, type ApprovalEvent } from "../lib/roster-approval"
import styles from "./roster-approval.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei",
})

/**
 * A case's record, oldest first. A send and the sender's own approval of the next step read as one entry, and an
 * action taken through an identity switch names the administrator who took it.
 */
export function ApprovalEvents({ events }: { events: ApprovalEvent[] }) {
  return (
    <ul className={styles.items}>
      {groupApprovalEvents(events).map(({ event, approval }) => {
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
