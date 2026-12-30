import { headers } from "next/headers"
import type { ReactNode } from "react"
import { AnimatedMain } from "./animated-main"
import { AppShell } from "./shell"
import { currentLineTestIdentity, lineTestMode } from "../lib/line-test-db"
import { isRosterMode, rosterSwitchView } from "../lib/roster-db"
import styles from "./help.module.css"
import workspace from "./roster-workspace.module.css"

/**
 * The frame of the public help pages. Someone signed in keeps their name and 登出 in the bar; everyone else, and
 * everyone while the sign-in cannot be read, still gets the page.
 */
export async function HelpShell({ children }: { children: ReactNode }) {
  const mode = lineTestMode(await headers())
  const identity = mode && await currentLineTestIdentity(mode).catch(() => undefined)
  const identitySwitch = identity && isRosterMode(mode) ? await rosterSwitchView(mode) : undefined
  return (
    <AppShell employee={identity?.employee ?? null} database={Boolean(mode)} hosted={Boolean(mode) && mode !== "local"} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${workspace.page}`} scene="feature">
        <div className={styles.help}>{children}</div>
      </AnimatedMain>
    </AppShell>
  )
}
