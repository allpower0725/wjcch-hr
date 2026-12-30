import type { Metadata } from "next"
import { FeatureHeader } from "../../components/feature-header"
import { HelpMap } from "../../components/help-map"
import { HelpShell } from "../../components/help-shell"
import { StationArrival } from "../../components/help-station"
import { helpFeature } from "../../lib/features"
import { helpGroups } from "../../lib/help"
import styles from "../../components/help.module.css"

export const metadata: Metadata = { title: helpFeature.title }

export default function HelpPage() {
  return (
    <HelpShell>
      <FeatureHeader feature={helpFeature} intro={false} />
      <div className={styles.hall}>
        <StationArrival className={styles.hallArt} />
        <div className={styles.hallWords}>
          <h2>您想完成什麼？</h2>
          <p>選一站出發，跟著畫面一步一步完成。</p>
        </div>
      </div>
      <HelpMap groups={helpGroups} />
    </HelpShell>
  )
}
