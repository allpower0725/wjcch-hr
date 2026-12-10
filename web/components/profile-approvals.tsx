import { Award, ClipboardCheck, ContactRound, GraduationCap, type LucideProps } from "lucide-react"
import type { ComponentType } from "react"
import { correctionStatusLabels, correctionStatusTones } from "../lib/punch-correction"
import { profileSectionLabels, type ProfileCard, type ProfileCase, type ProfileInbox, type ProfileSection } from "../lib/profile-change"
import { approvalRoleLabel } from "../lib/roster-approval"
import { ApprovalEvents } from "./approval-events"
import { EmptyDayArt } from "./calendar-art"
import { PortalLink } from "./loading-state"
import { ProfileDiff } from "./profile-diff"
import { ApprovalAction, ApprovalSteps } from "./roster-approval-actions"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"
import change from "./profile-change.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const noun = "個人資料審核"
const sectionIcons: Record<ProfileSection, ComponentType<LucideProps>> = {
  contact: ContactRound, education: GraduationCap, licenses: Award,
}
const descriptions = (label: string) => ({
  approve: `核准後，申請的${label}立即寫入員工資料。人事在送出後改過這部分資料時無法核准，請改為退回。`,
  return: "退回後，申請人可以依原因修改後重新送出。",
  reject: "駁回後案件結束並保留紀錄，申請人可以另提新申請。",
})

/** 主管簽核's personal data requests: those waiting on the viewer and those they handled in the last 30 days. */
export function ProfileApprovals({ inbox }: { inbox: ProfileInbox }) {
  return <>
    <CardList id="profile-waiting" title="待我簽核" cards={inbox.waiting} empty="目前沒有待您審核的個人資料申請。" />
    <CardList id="profile-recent" title="最近處理" cards={inbox.recent} empty="最近 30 天沒有處理過的個人資料申請。" status />
  </>
}

function CardList({ id, title, cards, empty, status }: { id: string; title: string; cards: ProfileCard[]; empty: string; status?: boolean }) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby={id}>
      <div className={styles.heading}>
        <h2 id={id} className={styles.title}>{title}</h2>
        <span className={panel.count}>{cards.length} 件</span>
      </div>
      {cards.length === 0
        ? <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{empty}</p></div>
        : <ul className={styles.items}>{cards.map((card) => {
          const Icon = status ? ClipboardCheck : sectionIcons[card.section]
          return <li key={card.caseId} className={styles.item}>
            <span className={styles.itemIcon}><Icon size={20} aria-hidden="true" /></span>
            <div className={styles.itemBody}>
              <h3 className={styles.itemTitle}>
                <PortalLink href={`/approvals?type=profile&case=${card.caseId}`}>{card.applicant} {card.employeeNo} · {card.unit}</PortalLink>
              </h3>
              {status && <ul className={styles.badges}>
                <li className={styles.badge} data-tone={correctionStatusTones[card.status]}>{correctionStatusLabels[card.status]}</li>
              </ul>}
              <p className={styles.itemMeta}>修改{profileSectionLabels[card.section]}</p>
              <p className={styles.itemMeta}><time dateTime={card.submittedAt}>{timestamp.format(new Date(card.submittedAt))}</time> 送出</p>
              {card.blockReason && card.status === "submitted" && <p className={styles.warning}>{card.blockReason}</p>}
            </div>
          </li>
        })}</ul>}
    </section>
  )
}

/** One personal data request as its reviewer sees it: what changes, row by row, with the review actions in turn. */
export function ProfileReviewCase({ detail }: { detail: ProfileCase }) {
  const { caseId, position, profile, applicant } = detail
  const label = profileSectionLabels[profile.section]
  const subject = `${applicant.name}的${label}修改`
  const text = descriptions(label)
  const review = (decision: "approve" | "return" | "reject") =>
    ({ action: "approvalReview", caseId, decision, position: position ?? 0, reason: "" }) as const
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="profile-review-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="profile-review-title">{applicant.name}的{label}修改申請</h2>
        <span className={styles.badge} data-tone={correctionStatusTones[detail.status]}>{correctionStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>{applicant.name} {applicant.employeeNo} · {applicant.unit}
        {detail.initiatorRole && ` · ${approvalRoleLabel(detail.initiatorRole)}`}</p>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前審核人 ${detail.assignee}`}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {position !== null && (detail.canReview || detail.canReturn || detail.canReject) && <div className={approval.actions}>
        {detail.canReview && <ApprovalAction request={review("approve")} endpoint="/api/approvals" noun={noun} outlined
          description={text.approve} needsHospitalAction={detail.needsHospitalAction}
          hospitalRecipient={detail.hospitalRecipient} subject={subject} />}
        {detail.canReturn && <ApprovalAction request={review("return")} endpoint="/api/approvals" noun={noun} outlined
          description={text.return} subject={subject} />}
        {detail.canReject && <ApprovalAction request={review("reject")} endpoint="/api/approvals" noun={noun} outlined
          description={text.reject} subject={subject} />}
      </div>}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="profile-review-content">
      <h2 className={styles.title} id="profile-review-content">申請內容</h2>
      <ProfileDiff body={profile} />
      {profile.note && <p className={change.noteText}><span>申請說明</span>{profile.note}</p>}
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="profile-review-steps">
      <h2 className={styles.title} id="profile-review-steps">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="profile-review-events">
      <h2 className={styles.title} id="profile-review-events">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </>
}
