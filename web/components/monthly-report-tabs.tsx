import { reportQuery, type ReportQuery, type ReportView } from "../lib/monthly-report"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import tabs from "./approval-type-tabs.module.css"
import styles from "./monthly-charts.module.css"

const views: readonly (readonly [ReportView, string])[] = [["charts", "統計圖表"], ["shifts", "班別統計"]]

/** 月報與月結's views, each with its own address for the month and unit on the page. */
export function MonthlyReportTabs({ current, month, unit, today }: Pick<ReportQuery, "month" | "unit"> & { current: ReportView; today: string }) {
  return (
    <nav className={styles.views} aria-label="月報內容">
      {views.map(([view, label]) => (
        <PortalLink key={view} href={`/monthly-report${reportQuery({ month, unit, today, view })}`} scroll={false} prefetch={false}
          className={`${buttons.basic} ${tabs.tab}`} data-tone={view === current ? "primary" : "neutral"}
          aria-current={view === current ? "page" : undefined}>{label}</PortalLink>
      ))}
    </nav>
  )
}
