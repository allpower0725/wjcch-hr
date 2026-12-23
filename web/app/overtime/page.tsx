import type { Metadata } from "next"
import type { ReactNode } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import FeatureRoute from "../[feature]/page"
import { ProgressUpdates } from "../../components/approval-progress"
import { AnimatedMain } from "../../components/animated-main"
import { PortalLink } from "../../components/loading-state"
import { CompensationBadge, OvertimeSections, UsageNotice } from "../../components/overtime-content"
import { NewOvertime, OvertimeCaseActions, OvertimeRequests } from "../../components/overtime-requests"
import { PortalEntry } from "../../components/portal"
import { AppShell } from "../../components/shell"
import { dayLabel, validAttendanceMonth } from "../../lib/attendance"
import { readMyAttendance } from "../../lib/attendance-db"
import { readPageAttention } from "../../lib/attention-items-db"
import { overtimeFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { overtimeDate, overtimeWindow, withPunches, type OvertimeCase, type OvertimeFailure, type OvertimeMonth, type OvertimeRequest, type OvertimeRoute } from "../../lib/overtime"
import { overtimeRequests } from "../../lib/overtime-db"
import { correctionStatusLabels, correctionStatusTones } from "../../lib/punch-correction"
import { approvalCaseId } from "../../lib/roster-approval"
import { offsetMonth } from "../../lib/roster-calendar"
import { isRosterMode, rosterSwitchView, type RosterMode } from "../../lib/roster-db"
import { taipeiDate, validRosterDate } from "../../lib/roster-draft"
import panel from "../../components/roster-workspace.module.css"
import styles from "../../components/punch-corrections.module.css"

export const metadata: Metadata = { title: overtimeFeature.title }

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const unavailable: OvertimeFailure = { status: 503, error: "暫時無法讀取加班申請，請稍後再試。" }

async function read<T>(mode: RosterMode, request: OvertimeRequest): Promise<T | OvertimeFailure> {
  try {
    return await overtimeRequests<T>(mode, request)
  } catch {
    return unavailable
  }
}

/**
 * 加班申請: a month of overtime with what it came to, or one request with ?case=. ?date= (from 打卡紀錄) opens a new
 * request for that day, or says why that day cannot be asked for.
 */
export default async function OvertimePage({ searchParams }: PageProps<"/overtime">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: overtimeFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={overtimeFeature} database hosted={hosted} />

  const { month: requestedMonth, date, case: caseId } = await searchParams
  if (requestedMonth !== undefined && !validAttendanceMonth(requestedMonth)) notFound()
  if (date !== undefined && !validRosterDate(date)) notFound()
  if (caseId !== undefined && !approvalCaseId(caseId)) notFound()
  const thisMonth = taipeiDate().slice(0, 7)

  const identitySwitch = await rosterSwitchView(mode)
  const shell = (back: string, backLabel: string, children: ReactNode, action?: ReactNode) => (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={panel.workspace} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={backLabel}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>{overtimeFeature.title}</h1>
            {action}
          </header>
          {children}
        </div>
      </AnimatedMain>
    </AppShell>
  )

  if (caseId) {
    const detail = await read<OvertimeCase>(mode, { action: "overtimeCase", caseId })
    if ("error" in detail && detail.status === 401) return <PortalEntry feature={overtimeFeature} database hosted={hosted} />
    if ("error" in detail && (detail.status === 404 || detail.status === 400)) notFound()
    if ("error" in detail) return shell("/overtime", `返回${overtimeFeature.title}`, <p className="notice error">{detail.error}</p>)

    const caseMonth = detail.overtime.workDate.slice(0, 7)
    const month = caseMonth < offsetMonth(thisMonth, -12) ? thisMonth : caseMonth
    // Sending a returned request again needs the shifts around it and the route as it stands now.
    const [list, route] = detail.canResubmit
      ? await Promise.all([read<OvertimeMonth>(mode, { action: "overtimes", month }), read<OvertimeRoute>(mode, { action: "overtimeRoute" })])
      : []
    return shell(`/overtime?month=${month}`, `返回${overtimeFeature.title}`,
      <OvertimeDetail detail={detail} data={list && !("error" in list) ? list : undefined} route={route ?? unavailable} />)
  }

  // A day outside the months listed opens this month, which says why it cannot be asked for.
  const dateMonth = date?.slice(0, 7)
  const month = dateMonth && (dateMonth < offsetMonth(thisMonth, -12) || dateMonth > offsetMonth(thisMonth, 1)) ? thisMonth
    : dateMonth ?? requestedMonth ?? thisMonth
  // The punches of the days that can still be asked for afterwards, from last month too in its first week. Without them the
  // form opens as it would for a day to come.
  const today = taipeiDate()
  const punchMonths = [...new Set([overtimeWindow(today), today].map((day) => day.slice(0, 7)))]
  const [data, route, attention, ...punched] = await Promise.all([
    read<OvertimeMonth>(mode, { action: "overtimes", month }),
    read<OvertimeRoute>(mode, { action: "overtimeRoute" }),
    readPageAttention(mode, "overtime"),
    ...punchMonths.map((item) => readMyAttendance(mode, item)),
  ])
  if ("error" in data && data.status === 401) return <PortalEntry feature={overtimeFeature} database hosted={hosted} />
  if ("error" in data && (data.status === 400 || data.status === 422)) notFound()
  if ("error" in data) return shell("/", "返回工作台", <p className="notice error">{data.error}</p>)

  const key = `${month}-${date ?? ""}`
  const shown = { ...data, days: withPunches(data.days, punched, today) }
  return shell("/", "返回工作台", <div className={styles.layout}>
    <ProgressUpdates card="overtime" fresh={attention.updates} readAt={attention.readAt} />
    <OvertimeRequests key={key} data={shown} attention={attention.waiting} date={date} />
  </div>,
    <NewOvertime key={key} data={shown} route={route} date={date} />)
}

function OvertimeDetail({ detail, data, route }: { detail: OvertimeCase; data?: OvertimeMonth; route: OvertimeRoute | OvertimeFailure }) {
  const { overtime, status } = detail
  return <div className={styles.layout}>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="overtime-case-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="overtime-case-title">{dayLabel(overtimeDate(overtime.startsAt))}的加班申請</h2>
        <ul className={styles.badges}>
          <li className={styles.badge} data-tone={correctionStatusTones[status]}>{correctionStatusLabels[status]}</li>
          <CompensationBadge value={overtime.compensation} />
        </ul>
      </div>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}
        {detail.closedAt && status !== "submitted" &&
          <> · {correctionStatusLabels[status]} <time dateTime={detail.closedAt}>{timestamp.format(new Date(detail.closedAt))}</time></>}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {status === "submitted" && <UsageNotice usage={overtime.usage} />}
      {detail.previousCaseId && <p><PortalLink href={`/overtime?case=${detail.previousCaseId}`}>查看退回的前一件申請</PortalLink></p>}
      <OvertimeCaseActions detail={detail} days={data?.days ?? []} exempt={data?.exempt} route={route} />
    </section>
    <OvertimeSections detail={detail} />
  </div>
}
