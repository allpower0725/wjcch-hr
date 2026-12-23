import type { ReactNode } from "react"
import { ProgressKeeper } from "../../components/approval-progress"

/** Stays while a request is opened and closed, and with it the list of what was decided. */
export default function OvertimeLayout({ children }: { children: ReactNode }) {
  return <ProgressKeeper>{children}</ProgressKeeper>
}
