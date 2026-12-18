import { ChevronRight, type LucideProps } from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { EmptyDayArt } from "./calendar-art"
import { PortalLink } from "./loading-state"
import panel from "./roster-workspace.module.css"
import styles from "./approval-card-list.module.css"

export type ApprovalBadgeTone = "ok" | "issue" | "notice" | "neutral" | "primary"
export type ApprovalBadge = { label: string; tone?: ApprovalBadgeTone }
export type ApprovalListItem = {
  key: string
  href: string
  Icon: ComponentType<LucideProps>
  title: string
  badges?: ApprovalBadge[]
  meta: ReactNode[]
  warning?: string | null
}

/**
 * One list of 主管簽核: each item is a card that opens its case anywhere it is clicked. Only the title is the link, so
 * screen readers hear a short name; its hit area is stretched over the card.
 */
export function ApprovalCardList({ id, title, items, empty }: {
  id: string
  title: string
  items: ApprovalListItem[]
  empty: string
}) {
  return (
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby={id}>
      <div className={styles.heading}>
        <h2 id={id} className={styles.title}>{title}</h2>
        <span className={panel.count}>{items.length} 件</span>
      </div>
      {items.length === 0
        ? <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{empty}</p></div>
        : <ul className={styles.items}>{items.map(({ key, href, Icon, title: name, badges, meta, warning }) =>
          <li key={key}>
            <article className={styles.card}>
              <span className={styles.icon}><Icon size={20} aria-hidden="true" /></span>
              <div className={styles.body}>
                <h3 className={styles.cardTitle}><PortalLink className={styles.cardLink} href={href}>{name}</PortalLink></h3>
                {badges && badges.length > 0 && <ul className={styles.badges}>
                  {badges.map((badge) => <li key={badge.label} className={styles.badge} data-tone={badge.tone ?? "neutral"}>{badge.label}</li>)}
                </ul>}
                {meta.map((line, index) => <p key={index} className={styles.meta}>{line}</p>)}
                {warning && <p className={styles.warning}>{warning}</p>}
              </div>
              <ChevronRight className={styles.chevron} size={22} aria-hidden="true" />
            </article>
          </li>)}
        </ul>}
    </section>
  )
}
