import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import type { ReactNode } from "react"
import { FeatureArt } from "./feature-art"
import { PortalLink } from "./loading-state"
import type { Feature } from "../lib/features"
import { taipeiDate } from "../lib/roster-draft"
import styles from "./feature-header.module.css"
import tip from "./tip.module.css"

/**
 * A feature page's title bar: back, title, what the feature is for, and the page's own button. The bar stays at the top
 * of the screen while the page scrolls. The explanation stands beside the title; where there is no room for that it
 * takes a line of its own under the bar and scrolls away, so only one of the two is ever shown. Pages about a single
 * record leave it out with `intro={false}`.
 */
export function FeatureHeader({ feature, title = feature.title, back = "/", backLabel = "返回工作台", intro = true, inert, children }: {
  feature: Feature
  title?: string
  back?: string
  backLabel?: string
  intro?: boolean
  inert?: boolean
  /** The page's own button, at the end of the bar. */
  children?: ReactNode
}) {
  const note = (place: "bar" | "row") => (
    <p className={`${tip.tip} ${styles.intro}`} data-place={place} data-side={place === "bar" ? "right" : "bottom"}>
      <FeatureArt feature={feature} day={Number(taipeiDate().slice(8))} className={styles.art} />
      <span>{feature.description}</span>
    </p>
  )
  return (
    <>
      <header className={styles.header} data-intro={intro ? "" : undefined} inert={inert}>
        <Button className={styles.back} render={<PortalLink href={back} />} aria-label={backLabel}>
          <ArrowLeft size={22} aria-hidden="true" />
        </Button>
        <h1 className={styles.title}>{title}</h1>
        {intro && note("bar")}
        {children && <div className={styles.action}>{children}</div>}
      </header>
      {intro && note("row")}
    </>
  )
}
