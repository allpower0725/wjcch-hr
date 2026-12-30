import { TopicArt } from "./help-art"
import { PortalLink } from "./loading-state"
import type { HelpGroup, HelpTopic } from "../lib/help"
import { taipeiDate } from "../lib/roster-draft"
import styles from "./help.module.css"

function Station({ topic, day }: { topic: HelpTopic; day: number }) {
  const open = topic.guide || topic.roles
  const inside = <>
    <span className={styles.stop} aria-hidden="true" />
    <TopicArt slug={topic.slug} day={day} className={styles.stationArt} />
    <span className={styles.stationName}>
      <strong>{topic.title}</strong>
      {topic.roles && <span>{topic.roles.map((role) => role.title).join("、")}</span>}
      {!open && <span>準備中</span>}
    </span>
  </>
  return (
    <li className={styles.station} data-open={open ? "" : undefined} data-interchange={topic.roles ? "" : undefined}>
      {open ? <PortalLink href={`/help/${topic.slug}`} className={styles.stationLink}>{inside}</PortalLink>
        : <div className={styles.stationLink}>{inside}</div>}
    </li>
  )
}

/** What people come to do, as the lines and stations of a route map. */
export function HelpMap({ groups }: { groups: HelpGroup[] }) {
  const day = Number(taipeiDate().slice(8))
  return (
    <div className={styles.map}>
      {groups.map((group) => (
        <section key={group.slug} className={styles.line} data-line={group.slug} aria-labelledby={`line-${group.slug}`}>
          <h3 id={`line-${group.slug}`} className={styles.lineName}>{group.title}</h3>
          <ul className={styles.stations}>{group.topics.map((topic) => <Station key={topic.slug} topic={topic} day={day} />)}</ul>
        </section>
      ))}
    </div>
  )
}
