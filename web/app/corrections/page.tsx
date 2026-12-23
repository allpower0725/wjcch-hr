import type { Metadata } from "next"
import type { ReactNode } from "react"
import { headers } from "next/headers"
import { notFound, redirect } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import FeatureRoute from "../[feature]/page"
import { ProgressUpdates } from "../../components/approval-progress"
import { AnimatedMain } from "../../components/animated-main"
import { ApprovalEvents } from "../../components/approval-events"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { CorrectionCaseActions, CorrectionContent, OvertimeCorrectionContent, PunchCorrections } from "../../components/punch-corrections"
import { ApprovalSteps } from "../../components/roster-approval-actions"
import { AppShell } from "../../components/shell"
import { dayLabel, validAttendanceMonth } from "../../lib/attendance"
import { correctionsWaiting } from "../../lib/attention-items"
import { readPageAttention } from "../../lib/attention-items-db"
import { correctionFeature } from "../../lib/features"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { overtimeDate } from "../../lib/overtime"
import { correctionStatusLabels, correctionStatusTones, overtimeCorrection, type CorrectionCase, type CorrectionFailure, type CorrectionMonth,
  type CorrectionRequest, type CorrectionRoute, type CorrectionShift, type OvertimeCorrectionCase } from "../../lib/punch-correction"
import { punchCorrections } from "../../lib/punch-correction-db"
import { approvalCaseId } from "../../lib/roster-approval"
import { offsetMonth } from "../../lib/roster-calendar"
import { isRosterMode, rosterSwitchView, type RosterMode } from "../../lib/roster-db"
import { taipeiDate, validRosterDate } from "../../lib/roster-draft"
import panel from "../../components/roster-workspace.module.css"
import approval from "../../components/roster-approval.module.css"
import styles from "../../components/punch-corrections.module.css"

export const metadata: Metadata = { title: correctionFeature.title }

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const unavailable: CorrectionFailure = { status: 503, error: "暫時無法讀取補打卡，請稍後再試。" }

async function read<T>(mode: RosterMode, request: CorrectionRequest): Promise<T | CorrectionFailure> {
  try {
    return await punchCorrections<T>(mode, request)
  } catch {
    return unavailable
  }
}

type Detail = CorrectionCase | OvertimeCorrectionCase

/**
 * 補打卡: a month (this or last) of shifts and overtime to correct and the corrections sent, or one correction with ?case=.
 * ?date= opens that day's application when an end can still be corrected, otherwise the day's latest correction; ?overtime=
 * with its month does the same for approved overtime.
 */
export default async function CorrectionsPage({ searchParams }: PageProps<"/corrections">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: correctionFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={correctionFeature} database hosted={hosted} />

  const { month: requestedMonth, date, case: caseId, overtime: overtimeCaseId } = await searchParams
  if (requestedMonth !== undefined && !validAttendanceMonth(requestedMonth)) notFound()
  if (date !== undefined && !validRosterDate(date)) notFound()
  if (caseId !== undefined && !approvalCaseId(caseId)) notFound()
  if (overtimeCaseId !== undefined && !approvalCaseId(overtimeCaseId)) notFound()
  const thisMonth = taipeiDate().slice(0, 7)
  const firstMonth = offsetMonth(thisMonth, -1)
  const inPeriod = (month: string) => month >= firstMonth && month <= thisMonth

  const identitySwitch = await rosterSwitchView(mode)
  const shell = (back: string, backLabel: string, children: ReactNode) => (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={panel.workspace} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={backLabel}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>{correctionFeature.title}</h1>
          </header>
          {children}
        </div>
      </AnimatedMain>
    </AppShell>
  )

  if (caseId) {
    const detail = await read<Detail>(mode, { action: "correctionCase", caseId })
    if ("error" in detail && detail.status === 401) return <PortalEntry feature={correctionFeature} database hosted={hosted} />
    if ("error" in detail && (detail.status === 404 || detail.status === 400)) notFound()
    if ("error" in detail) return shell("/corrections", `返回${correctionFeature.title}`, <p className="notice error">{detail.error}</p>)

    const month = detail.correction.date.slice(0, 7)
    // Sending a returned correction again starts from the day as it stands now.
    const [list, route] = detail.canResubmit && inPeriod(month)
      ? await Promise.all([
        read<CorrectionMonth>(mode, { action: "corrections", month }),
        read<CorrectionRoute>(mode, { action: "correctionRoute" }),
      ])
      : [undefined, undefined]
    const current = list && !("error" in list) ? correctable(list, detail) : undefined
    return shell(`/corrections?month=${month}`, `返回${correctionFeature.title}`, <CorrectionDetail detail={detail}
      current={current} route={route ?? unavailable}
      resubmitBlock={!inPeriod(month) ? "只能申請本月與上個月的補打卡。" : list && "error" in list ? list.error : undefined} />)
  }

  const month = date?.slice(0, 7) ?? requestedMonth ?? thisMonth
  if (!inPeriod(month)) notFound()
  const [data, route, attention] = await Promise.all([
    read<CorrectionMonth>(mode, { action: "corrections", month }),
    read<CorrectionRoute>(mode, { action: "correctionRoute" }),
    readPageAttention(mode, "corrections"),
  ])
  if ("error" in data && data.status === 401) return <PortalEntry feature={correctionFeature} database hosted={hosted} />
  if ("error" in data && (data.status === 400 || data.status === 422)) notFound()
  if ("error" in data) return shell("/", "返回工作台", <p className="notice error">{data.error}</p>)

  const openable = date !== undefined && !data.exempt && data.hasAccount && data.shifts.some((item) => item.date === date)
  const latest = date !== undefined && !openable ? data.applications.find((item) => item.date === date) : undefined
  if (latest) redirect(`/corrections?case=${latest.caseId}`)
  const overtimeOpenable = overtimeCaseId !== undefined && !data.exempt && data.hasAccount
    && Boolean(data.overtime?.some((item) => item.caseId === overtimeCaseId && item.result.apply.length > 0))
  const latestOvertime = overtimeCaseId !== undefined && !overtimeOpenable
    ? data.overtimeApplications?.find((item) => item.overtimeCaseId === overtimeCaseId) : undefined
  if (latestOvertime) redirect(`/corrections?case=${latestOvertime.caseId}`)

  return shell("/", "返回工作台", <div className={styles.layout}>
    <ProgressUpdates card="corrections" fresh={attention.updates} readAt={attention.readAt} />
    {/* Only this month has a month before it to open. */}
    <PunchCorrections key={month} data={data} route={route}
      waitingBefore={month === thisMonth ? correctionsWaiting(attention.waiting, firstMonth) : 0}
      initialDate={openable ? date : undefined} missingDate={date !== undefined && !openable ? date : undefined}
      initialOvertime={overtimeOpenable ? overtimeCaseId : undefined} missingOvertime={overtimeCaseId !== undefined && !overtimeOpenable} />
  </div>)
}

/** The shift or overtime of a returned correction as it stands now, while an end of it can still be corrected. */
function correctable(list: CorrectionMonth, detail: Detail): CorrectionShift | undefined {
  if (detail.type === "punch_correction") return list.shifts.find((item) => item.date === detail.correction.date)
  const item = list.overtime?.find(({ caseId, result }) => caseId === detail.correction.overtime.caseId && result.apply.length > 0)
  return item && overtimeCorrection(item)
}

function CorrectionDetail({ detail, current, route, resubmitBlock }: {
  detail: Detail
  current?: CorrectionShift
  route: CorrectionRoute | CorrectionFailure
  resubmitBlock?: string
}) {
  const overtime = detail.type === "overtime_correction"
  const day = overtime ? `${dayLabel(overtimeDate(detail.correction.overtime.startsAt))}加班` : dayLabel(detail.correction.date)
  return <div className={styles.layout}>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-case-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="correction-case-title">{day}的補打卡申請</h2>
        <span className={styles.badge} data-tone={correctionStatusTones[detail.status]}>{correctionStatusLabels[detail.status]}</span>
      </div>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · 目前簽核人 ${detail.assignee}`}
        {detail.closedAt && detail.status !== "submitted" &&
          <> · {correctionStatusLabels[detail.status]} <time dateTime={detail.closedAt}>{timestamp.format(new Date(detail.closedAt))}</time></>}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {detail.previousCaseId && <p><PortalLink href={`/corrections?case=${detail.previousCaseId}`}>查看退回的前一件申請</PortalLink></p>}
      <CorrectionCaseActions detail={detail} current={current} route={route} resubmitBlock={resubmitBlock} />
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="correction-content-title">
      <h2 className={styles.title} id="correction-content-title">申請內容</h2>
      {overtime ? <OvertimeCorrectionContent correction={detail.correction} /> : <CorrectionContent correction={detail.correction} />}
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="correction-steps-title">
      <h2 className={styles.title} id="correction-steps-title">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="correction-events-title">
      <h2 className={styles.title} id="correction-events-title">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </div>
}
