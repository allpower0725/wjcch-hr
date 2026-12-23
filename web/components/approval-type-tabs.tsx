import { CalendarDays, CalendarMinus, ContactRound, Fingerprint, Timer } from "lucide-react"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import styles from "./approval-type-tabs.module.css"

const types = [
  { key: "roster", label: "班表", href: "/approvals?type=roster", Icon: CalendarDays },
  { key: "corrections", label: "補打卡", href: "/approvals?type=corrections", Icon: Fingerprint },
  { key: "leave", label: "請假/調班", href: "/approvals?type=leave", Icon: CalendarMinus },
  { key: "overtime", label: "加班", href: "/approvals?type=overtime", Icon: Timer },
  { key: "profile", label: "個人資料", href: "/approvals?type=profile", Icon: ContactRound },
] as const

export type ApprovalType = (typeof types)[number]["key"]

/**
 * 主管簽核's kinds of work, each with what waits on the viewer. They are links, not ARIA tabs: each kind has its own
 * address, so going back and reloading return to it.
 */
export function ApprovalTypeTabs({ current, counts }: {
  current: ApprovalType
  counts: Record<ApprovalType, number>
}) {
  return (
    <nav className={styles.tabs} aria-label="簽核類型">
      {types.map(({ key, label, href, Icon }) => (
        <PortalLink key={key} href={href} className={`${buttons.basic} ${styles.tab}`} data-tone={key === current ? "primary" : "neutral"}
          aria-current={key === current ? "page" : undefined}
          aria-label={counts[key] ? `${label}，待處理 ${counts[key]} 件` : label}>
          <Icon size={18} aria-hidden="true" /><span>{label}</span>
          {counts[key] > 0 && <span className={styles.count} aria-hidden="true">{counts[key]}</span>}
        </PortalLink>
      ))}
    </nav>
  )
}
