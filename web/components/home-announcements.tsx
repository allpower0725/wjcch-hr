import { ArrowRight, Megaphone } from "lucide-react"
import { dateRangeLabel, type HomeAnnouncements } from "../lib/hospital-calendar"
import { AnnouncementArt } from "./calendar-art"
import { PortalLink } from "./loading-state"
import styles from "./home-announcements.module.css"

/** The home page shows this many announcements; the rest are a click away on today's calendar. */
export const homeAnnouncementLimit = 3

/**
 * Announcements running today, above the services. Each card's title links to today's details on the calendar,
 * and its hit area covers the card; the content shows its first two lines. Nothing shows when none are running.
 * The cards fade in with the dashboard's own reveal.
 */
export function HomeAnnouncementBoard({ data }: { data?: HomeAnnouncements }) {
  if (!data?.announcements.length) return null
  const { today, announcements } = data
  const href = `/calendar?date=${today}#calendar-day`
  const shown = announcements.slice(0, homeAnnouncementLimit)
  return (
    <section className={styles.board} aria-labelledby="announcements-title">
      <div className={styles.head} data-reveal>
        <h2 id="announcements-title" className={styles.title}>院內公告</h2>
        <AnnouncementArt className={styles.art} />
      </div>
      <ul className={styles.list}>
        {shown.map((item) => (
          <li key={item.id} data-reveal>
            <article className={styles.card}>
              <Megaphone className={styles.icon} size={20} aria-hidden="true" />
              <h3 className={styles.cardTitle}>
                <PortalLink className={styles.cardLink} href={href} prefetch={false}>{item.title}</PortalLink>
              </h3>
              <p className={styles.period}>公告期間 {dateRangeLabel(item.startDate, item.endDate)}</p>
              <p className={styles.content}>{item.content}</p>
            </article>
          </li>
        ))}
      </ul>
      {announcements.length > shown.length && (
        <PortalLink className={styles.more} href={href} prefetch={false}>
          <span>查看全部 {announcements.length} 則公告</span><ArrowRight size={18} aria-hidden="true" />
        </PortalLink>
      )}
    </section>
  )
}
