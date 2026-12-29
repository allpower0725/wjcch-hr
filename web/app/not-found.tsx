import { ArrowRight, FileQuestion } from "lucide-react"
import type { Metadata } from "next"
import { PortalLink } from "../components/loading-state"
import { AppShell } from "../components/shell"

export const metadata: Metadata = { title: "找不到內容" }

/** A link to something that is gone, or that belongs to someone else than the person now signed in. */
export default function NotFound() {
  return (
    <AppShell employee={null} hosted={process.env.VERCEL === "1"}>
      <main id="main-content" tabIndex={-1} className="site-width binding-layout">
        <section className="auth-card" aria-labelledby="not-found-title">
          <div className="auth-heading">
            <span className="auth-icon"><FileQuestion aria-hidden="true" /></span>
            <h1 id="not-found-title">找不到內容</h1>
            <p>這件資料可能已不存在，或不在目前登入身分的查看範圍。</p>
          </div>
          <PortalLink className="button primary" href="/">返回工作台<ArrowRight size={18} aria-hidden="true" /></PortalLink>
        </section>
      </main>
    </AppShell>
  )
}
