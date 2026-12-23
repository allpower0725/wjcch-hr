import { FooterTrain } from "./footer-train"
import { HospitalMarkPaths } from "./hospital-mark"
import { PortalLink } from "./loading-state"
import { calendarFeature, orgChartFeature, profileFeature } from "../lib/features"
import { lineAccountUrl } from "../lib/line-official"
import styles from "./site-footer.module.css"

/**
 * Every page's footer: Wuri's landscape over the hospital's name and the environment. The home page's is taller, with
 * the train pulling in, and links the services people look up most once they are signed in.
 */
export function SiteFooter({ home = false, links = false, hosted }: { home?: boolean; links?: boolean; hosted: boolean }) {
  return (
    <footer className={styles.footer} data-home={home ? "" : undefined}>
      <div className={styles.landscape}><FooterTrain arrives={home} /></div>
      <div className={`site-width ${styles.body}`}>
        <div className={styles.name}>
          <svg viewBox="0 0 41 42" aria-hidden="true" focusable="false"><HospitalMarkPaths /></svg>
          <div><strong>烏日澄清醫院</strong><span>人力資源管理系統</span></div>
        </div>
        {links && (
          <nav className={styles.links} aria-label="常用連結">
            {[calendarFeature, orgChartFeature, profileFeature].map(({ slug, title }) => (
              <PortalLink key={slug} href={`/${slug}`} prefetch={false}>{title}</PortalLink>
            ))}
            <a href={lineAccountUrl} target="_blank" rel="noreferrer">LINE 官方帳號<span className="sr-only">（開新分頁）</span></a>
          </nav>
        )}
        <p className={styles.environment}>{hosted ? "院內人資測試環境" : "本機測試環境 · 使用合成資料"}</p>
      </div>
    </footer>
  )
}
