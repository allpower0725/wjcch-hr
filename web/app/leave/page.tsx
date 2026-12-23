import type { Metadata } from "next"
import type { ReactNode } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { ArrowLeft } from "lucide-react"
import FeatureRoute from "../[feature]/page"
import { ProgressUpdates } from "../../components/approval-progress"
import { AnimatedMain } from "../../components/animated-main"
import { ApprovalEvents } from "../../components/approval-events"
import { CancelActions, CancelContent } from "../../components/leave-cancellation"
import { LeaveCaseActions, LeaveContent, LeaveRequests } from "../../components/leave-requests"
import { SwapContent } from "../../components/shift-swaps"
import { PortalLink } from "../../components/loading-state"
import { PortalEntry } from "../../components/portal"
import { ApprovalSteps } from "../../components/roster-approval-actions"
import { AppShell } from "../../components/shell"
import { dayLabel, validAttendanceMonth } from "../../lib/attendance"
import { leaveFeature } from "../../lib/features"
import { readPageAttention } from "../../lib/attention-items-db"
import type { CancelCase } from "../../lib/leave-cancellation"
import { leaveStatusLabels, leaveStatusTones, taipeiStamp, type LeaveCase, type LeaveFailure, type LeaveRequest, type LeaveRoute,
  type MyLeaves } from "../../lib/leave-request"
import { readLeaveUnitCalendar } from "../../lib/leave-calendar-db"
import { leaveRequests } from "../../lib/leave-request-db"
import { currentLineTestIdentity, lineTestMode } from "../../lib/line-test-db"
import { approvalCaseId } from "../../lib/roster-approval"
import { waitingText, type SwapCase } from "../../lib/shift-swap"
import { isRosterMode, rosterSwitchView, type RosterMode } from "../../lib/roster-db"
import { offsetMonth } from "../../lib/roster-calendar"
import { taipeiDate, validRosterDate } from "../../lib/roster-draft"
import panel from "../../components/roster-workspace.module.css"
import approval from "../../components/roster-approval.module.css"
import styles from "../../components/punch-corrections.module.css"

export const metadata: Metadata = { title: leaveFeature.title }

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const unavailable: LeaveFailure = { status: 503, error: "暫時無法讀取請假紀錄，請稍後再試。" }

async function read<T>(mode: RosterMode, request: LeaveRequest): Promise<T | LeaveFailure> {
  try {
    return await leaveRequests<T>(mode, request)
  } catch {
    return unavailable
  }
}

/**
 * 請假/調班: a month of leave requests with 特休 and 補休 at a glance, or one request with ?case=. ?date= (from 打卡紀錄)
 * opens a new application for that day's shift, or says why that day cannot take leave.
 */
export default async function LeavePage({ searchParams }: PageProps<"/leave">) {
  const mode = lineTestMode(await headers())
  // Without the database the page stays the generic feature preview.
  if (!isRosterMode(mode)) return FeatureRoute({ params: Promise.resolve({ feature: leaveFeature.slug }), searchParams })

  const hosted = mode !== "local"
  const identity = await currentLineTestIdentity(mode)
  if (!identity) return <PortalEntry feature={leaveFeature} database hosted={hosted} />

  const { month: requestedMonth, date, case: caseId } = await searchParams
  if (requestedMonth !== undefined && !validAttendanceMonth(requestedMonth)) notFound()
  if (date !== undefined && !validRosterDate(date)) notFound()
  if (caseId !== undefined && !approvalCaseId(caseId)) notFound()
  const thisMonth = taipeiDate().slice(0, 7)

  const identitySwitch = await rosterSwitchView(mode)
  const shell = (back: string, backLabel: string, children: ReactNode) => (
    <AppShell employee={identity.employee} database hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className={`site-width workspace ${panel.page}`} scene="feature">
        <div className={panel.workspace} data-reveal>
          <header className={panel.pageHeader}>
            <Button className={panel.back} render={<PortalLink href={back} />} aria-label={backLabel}>
              <ArrowLeft size={22} aria-hidden="true" />
            </Button>
            <h1 className={panel.title}>{leaveFeature.title}</h1>
          </header>
          {children}
        </div>
      </AnimatedMain>
    </AppShell>
  )

  if (caseId) {
    const detail = await read<Detail>(mode, { action: "leaveCase", caseId })
    if ("error" in detail && detail.status === 401) return <PortalEntry feature={leaveFeature} database hosted={hosted} />
    if ("error" in detail && (detail.status === 404 || detail.status === 400)) notFound()
    if ("error" in detail) return shell("/leave", `返回${leaveFeature.title}`, <p className="notice error">{detail.error}</p>)

    // 長假 can start before or after the months the page opens; it is listed from the month it was sent.
    const caseMonth = caseDate(detail).slice(0, 7)
    const month = caseMonth > offsetMonth(thisMonth, 12) || caseMonth < offsetMonth(thisMonth, -12) ? thisMonth : caseMonth
    // Sending a returned request again checks the balances and the route as they stand now; a leave starts again in its month.
    const cancelling = detail.type === "leave_cancel" ? detail.canResubmit : detail.type === "leave" && detail.canCancel
    const [list, route] = await Promise.all([
      detail.canResubmit && !cancelling ? read<MyLeaves>(mode, { action: "leaves", month }) : undefined,
      detail.canResubmit || cancelling ? read<LeaveRoute>(mode, { action: "leaveRoute" }) : undefined,
    ])
    const current = list && !("error" in list) ? list : undefined
    return shell(`/leave?month=${month}`, `返回${leaveFeature.title}`, <LeaveDetail detail={detail} annual={current?.annual} comp={current?.comp}
      today={current?.today} workDays={current?.workDays} leaveDays={current?.leaveDays} month={current?.month ?? month}
      route={route ?? unavailable}
      listError={list && "error" in list ? list.error : undefined} />)
  }

  const month = date?.slice(0, 7) ?? requestedMonth ?? thisMonth
  const [data, route, unit, attention] = await Promise.all([
    read<MyLeaves>(mode, { action: "leaves", month, ...(date && { date }) }),
    read<LeaveRoute>(mode, { action: "leaveRoute" }),
    readLeaveUnitCalendar(mode, identity.employee.employeeNo, month),
    readPageAttention(mode, "leave"),
  ])
  if ("error" in data && data.status === 401) return <PortalEntry feature={leaveFeature} database hosted={hosted} />
  if ("error" in data && (data.status === 400 || data.status === 422)) notFound()
  if ("error" in data) return shell("/", "返回工作台", <p className="notice error">{data.error}</p>)

  return shell("/", "返回工作台", <div className={styles.layout}>
    <ProgressUpdates card="leave" fresh={attention.updates} readAt={attention.readAt} />
    <LeaveRequests key={`${month}-${date ?? ""}`} data={data} route={route} unit={unit} attention={attention.waiting} />
  </div>)
}

type Detail = LeaveCase | SwapCase | CancelCase

/** The day a case is about: a 調班's first date, or the day the leave (of a 銷假) starts. */
function caseDate(detail: Detail) {
  if (detail.type === "shift_swap") return detail.swap.date
  return taipeiStamp(detail.type === "leave" ? detail.leave.startsAt : detail.cancel.startsAt).slice(0, 10)
}

function caseTitle(detail: Detail) {
  const day = dayLabel(caseDate(detail))
  if (detail.type === "shift_swap") return `${day}的調班申請`
  if (detail.type === "leave_cancel") return `${day}${detail.cancel.byDay ? "起長假" : "請假"}的銷假申請`
  return `${day}${detail.leave.byDay ? "起的長假申請" : "的請假申請"}`
}

function LeaveDetail({ detail, annual, comp, today, workDays, leaveDays, month, route, listError }: {
  detail: Detail
  annual?: MyLeaves["annual"]
  comp?: MyLeaves["comp"]
  today?: string
  workDays?: MyLeaves["workDays"]
  leaveDays?: MyLeaves["leaveDays"]
  month: string
  route: LeaveRoute | LeaveFailure
  listError?: string
}) {
  const declined = detail.events.some((event) => event.action === "decline")
  // A leave given back whole was closed when it was approved; its 銷假 has the later date.
  const closed = detail.status === "cancelled" ? "approved" : detail.status
  const confirming = detail.steps.some((step) => step.current && step.action === "confirm")
  return <>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-case-title">
      <div className={styles.heading}>
        <h2 className={styles.title} id="leave-case-title">
          {caseTitle(detail)}</h2>
        {declined ? <span className={styles.badge} data-tone="issue">對方不同意</span>
          : <span className={styles.badge} data-tone={leaveStatusTones[detail.status]}>{leaveStatusLabels[detail.status]}</span>}
      </div>
      <p className={styles.note}>送出 <time dateTime={detail.submittedAt}>{timestamp.format(new Date(detail.submittedAt))}</time>
        {detail.status === "submitted" && detail.assignee && ` · ${waitingText(detail.assignee, confirming)}`}
        {detail.closedAt && detail.status !== "submitted" &&
          <> · {leaveStatusLabels[closed]} <time dateTime={detail.closedAt}>{timestamp.format(new Date(detail.closedAt))}</time></>}</p>
      {detail.blockReason && <p className={styles.warning}>{detail.blockReason}</p>}
      {detail.previousCaseId && <p><PortalLink href={`/leave?case=${detail.previousCaseId}`}>查看退回的前一件申請</PortalLink></p>}
      {listError && detail.canResubmit && <p className="notice error">{listError}</p>}
      {detail.type === "leave_cancel" || detail.type === "leave" && detail.canCancel
        ? <CancelActions detail={detail} route={route} today={taipeiDate()} />
        : <LeaveCaseActions detail={detail} annual={annual} comp={comp} today={today} workDays={workDays} leaveDays={leaveDays} month={month}
            route={route} />}
    </section>
    <section className={`${panel.panel} ${styles.section}`} aria-labelledby="leave-content-title">
      <h2 className={styles.title} id="leave-content-title">申請內容</h2>
      {detail.type === "shift_swap" ? <SwapContent swap={detail.swap} applicant={detail.applicant} />
        : detail.type === "leave_cancel"
          ? <CancelContent cancel={detail.cancel} applicant={detail.cancel.type ? undefined : detail.applicant} linked />
          : <LeaveContent leave={detail.leave} applicant={detail.leave.type ? undefined : detail.applicant}
              cancellations={detail.cancellations} />}
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="leave-steps-title">
      <h2 className={styles.title} id="leave-steps-title">簽核關卡</h2>
      <ApprovalSteps steps={detail.steps} />
    </section>
    <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="leave-events-title">
      <h2 className={styles.title} id="leave-events-title">處理紀錄</h2>
      <ApprovalEvents events={detail.events} />
    </section>
  </>
}
