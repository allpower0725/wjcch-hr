import type { Metadata } from "next"
import { cookies, headers } from "next/headers"
import { notFound } from "next/navigation"
import { LiffVerification } from "../../components/liff-verification"
import { LineWebLogin } from "../../components/line-web-login"
import { HostedLiffLanding, LineEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { bindingFailureLimit } from "../../lib/binding-policy"
import { featureForPath } from "../../lib/features"
import { isLiffAutoLogin } from "../../lib/liff-entry"
import { bindingErrorBody } from "../../lib/line-binding-errors"
import { isLinePilot, lineCookieNames, lineTestMode } from "../../lib/line-test-db"
import { lineWebProblem } from "../../lib/line-web-login"
import { localLineTunnelOrigin } from "../../lib/prototype-host"
import { isSharedComputer } from "../../lib/sign-in-device"

export const metadata: Metadata = {
  title: "LINE 身分驗證",
  referrer: "no-referrer",
}

export default async function LiffPage({ searchParams }: PageProps<"/liff">) {
  const requestHeaders = await headers()
  const mode = lineTestMode(requestHeaders)
  if (localLineTunnelOrigin() && mode !== "tunnel" && mode !== "pilot") notFound()
  const { attempts, demo, problem, returnTo, start } = await searchParams
  const feature = typeof returnTo === "string" ? featureForPath(returnTo) : undefined
  const scenario = demo === "leave" ? "leave" : "first"
  if (mode === "local") return <LineEntry database scenario={scenario} feature={feature} />

  const liffId = process.env.LINE_LIFF_ID?.trim()
  if (!liffId || !process.env.LINE_LOGIN_CHANNEL_ID?.trim()) return <HostedLiffLanding />

  const shared = { autoLogin: isLiffAutoLogin(start), tunnel: mode === "tunnel", pilot: isLinePilot(mode), scenario,
    returnTo: feature ? `/${feature.slug}` : "/" }
  if (mode && isSharedComputer(requestHeaders)) {
    const triesLeft = Number(attempts)
    const binding = (await cookies()).has(lineCookieNames(mode).binding)
      && Number.isInteger(triesLeft) && triesLeft >= 1 && triesLeft <= bindingFailureLimit
    const refused = typeof problem === "string" && !lineWebProblem(problem) ? bindingErrorBody(problem).body : undefined
    return (
      <AppShell employee={null} hosted>
        <main id="main-content" tabIndex={-1} className="site-width binding-layout">
          <LineWebLogin {...shared} problem={lineWebProblem(problem) ?? refused?.error} detail={refused?.detail}
            attempts={binding ? triesLeft : undefined} />
        </main>
      </AppShell>
    )
  }

  return (
    <AppShell employee={null} hosted>
      <main id="main-content" tabIndex={-1} className="site-width binding-layout">
        <LiffVerification {...shared} liffId={liffId} binding={!!mode} />
      </main>
    </AppShell>
  )
}
