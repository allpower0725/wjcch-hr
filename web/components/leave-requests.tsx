"use client"

import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { DateInput } from "@ui-sdk/react/date-input"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { TimeInput } from "@ui-sdk/react/time-input"
import { ArrowLeftRight, CalendarMinus, CalendarPlus, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, ClipboardList, Eye,
  FilePen, LoaderCircle, Send, Undo2, X } from "lucide-react"
import { dayLabel, monthLabel } from "../lib/attendance"
import {
  annualProblem, formatLeaveHours, isLateLeave, leaveProblems, leaveRangeLabel, leaveShiftLabel, leaveStamp, leaveStatusLabels,
  leaveStatusTones, leaveTextLimit, leaveTypeLabels, leaveTypes, taipeiStamp, trimLeaveText, type AnnualLeaveBalance,
  type LeaveApplication, type LeaveCase, type LeaveFailure, type LeaveForm, type LeavePost, type LeaveQuote, type LeaveRequestBody,
  type LeaveRoute, type LeaveShift, type LeaveType, type MyLeaves,
} from "../lib/leave-request"
import { offsetMonth } from "../lib/roster-calendar"
import { applicationTitle, waitingText, withConfirmStep, type SwapCase, type SwapPerson } from "../lib/shift-swap"
import { useRosterIdentity } from "./admin-identity-controls"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { Done, RoutePreview } from "./punch-corrections"
import {
  leaveUnavailable as unavailable, PersonPicker, postLeave, RosterChanges, SwapConfirmations, SwapDecision, SwapForm, type SwapPrevious,
} from "./shift-swaps"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-requests.module.css"

gsap.registerPlugin(useGSAP)

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const typeItems = leaveTypes.map((item) => ({ value: item.key, label: item.label }))

let lastShown: { month: string; from?: string; at: number } | undefined

/** 1 or -1 when the month was just turned forward or back, so the list slides in from that side; 0 on first load. */
function slideDirection(month: string) {
  const now = performance.now()
  if (lastShown?.month !== month) lastShown = { month, from: lastShown?.month, at: now }
  const { from, at } = lastShown
  if (!from || now - at > 1500) return 0
  return month > from ? 1 : -1
}

/** 8 or 3.5: minutes as a number of hours. */
const hours = (minutes: number) => Number((minutes / 60).toFixed(2))

/** A form stamp (Taipei YYYY-MM-DDTHH:MM) as a moment. */
const stampMoment = (stamp: string) => `${stamp}:00+08:00`

/**
 * One month of 請假/調班 for the signed-in employee or the person an administrator switched to: 特休 and this month's
 * leave at a glance, the way to ask for leave or a 調班, what colleagues asked this employee to agree to, and the requests
 * in the month.
 */
export function LeaveRequests({ data, route }: { data: MyLeaves; route: LeaveRoute | LeaveFailure }) {
  const { month, today, firstMonth, lastMonth, annual, monthMinutes, applications, confirmations, workDays, prefill } = data
  const router = useRouter()
  const root = useRef<HTMLDivElement>(null)
  const lists = useRef<HTMLDivElement>(null)
  const [refreshing, startRefresh] = useTransition()
  const [notice, setNotice] = useState("")
  const pending = applications.filter((item) => item.status === "submitted").length
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)
  const opened = prefill && "start" in prefill ? prefill : undefined

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(lists.current, { xPercent: 6 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
      gsap.from("[data-leave-art]", {
        scale: 0.88, opacity: 0, duration: 0.5, ease: "back.out(1.7)", transformOrigin: "50% 60%", clearProps: "transform,opacity",
      })
      gsap.from("[data-confirm]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.06, ease: "power2.out", clearProps: "transform,opacity" })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [month] })

  const done = (text: string) => {
    setNotice(text)
    startRefresh(() => router.refresh())
  }

  return (
    <div ref={root} className={look.layout}>
      <LoadingFeedback message={refreshing ? "正在更新請假紀錄…" : undefined} />
      <section className={`${panel.panel} ${look.hero}`} aria-labelledby="leave-month">
        <div className={look.heroText}>
          <h2 id="leave-month" className={look.month}>{monthLabel(month)}</h2>
          <dl className={look.stats}>
            <div data-stat><dt>特休餘額</dt><dd>{annual.set && annual.balanceMinutes !== null
              ? <><span className={look.big}>{hours(annual.balanceMinutes)}</span> 小時</> : <span className={styles.unset}>未設定</span>}</dd></div>
            <div data-stat><dt>簽核中</dt><dd><span className={look.big}>{pending}</span> 件</dd></div>
            <div data-stat><dt>本月請假</dt><dd><span className={look.big}>{hours(monthMinutes)}</span> 小時</dd></div>
          </dl>
          <AnnualNote annual={annual} />
          <div className={styles.apply} data-stat>
            <LeaveDialog annual={annual} today={today} workDays={workDays} route={route} prefill={opened} prefillDate={prefill?.date}
              initiallyOpen={Boolean(opened)} onDone={() => startRefresh(() => router.refresh())} />
          </div>
        </div>
        <LeaveArt className={look.art} />
      </section>

      <div className={styles.status} role="status">{notice && <p className="notice info">{notice}</p>}</div>
      <SwapConfirmations items={confirmations} onDone={done} />

      <nav className={look.toolbar} aria-label="月份">
        <MonthLink month={previous} enabled={previous >= firstMonth} label="上個月" />
        <MonthLink month={next} enabled={next <= lastMonth} label="下個月" />
      </nav>

      {prefill && "problem" in prefill && <p className="notice info">{dayLabel(prefill.date)}：{prefill.problem}</p>}

      <div ref={lists} className={look.lists}>
        <section className={`${panel.panel} ${look.section}`} aria-labelledby="leave-applications">
          <div className={look.heading}>
            <h2 id="leave-applications" className={look.title}>我的申請</h2>
            <span className={panel.count}>{applications.length} 件</span>
          </div>
          {applications.length === 0 ? <Empty text="這個月還沒有請假或調班申請。" />
            : <ul className={look.items}>{applications.map((item) => <ApplicationItem key={item.caseId} item={item} />)}</ul>}
        </section>
      </div>
    </div>
  )
}

/** 特休 that is still being approved, the hours that can be asked for and the next grant; or that HR has not set it yet. */
function AnnualNote({ annual }: { annual: AnnualLeaveBalance }) {
  if (!annual.set) return <p className={look.breakdown} data-stat>尚未設定特休起始餘額，請洽人事</p>
  const parts = [
    annual.pendingMinutes > 0 && annual.availableMinutes !== null
      ? `特休簽核中 ${formatLeaveHours(annual.pendingMinutes)}，可再申請 ${formatLeaveHours(annual.availableMinutes)}` : "",
    annual.nextGrant ? `${dayLabel(annual.nextGrant.date)}發放 ${formatLeaveHours(annual.nextGrant.minutes)}` : "",
  ].filter(Boolean)
  return parts.length ? <p className={look.breakdown} data-stat>{parts.join("；")}</p> : null
}

function ApplicationItem({ item }: { item: LeaveApplication }) {
  const swap = item.kind === "swap"
  const range = swap ? "" : leaveRangeLabel(item.startsAt, item.endsAt)
  const title = applicationTitle(item)
  const Icon = swap ? ArrowLeftRight : ClipboardList
  const waiting = item.status === "submitted" ? waitingText(item.assignee, item.confirming) : ""
  return (
    <li className={look.item} data-tone={item.declined ? "issue" : undefined}>
      <span className={look.itemIcon}><Icon size={20} aria-hidden="true" /></span>
      <div className={look.itemBody}>
        <h3 className={look.itemTitle}>{title}</h3>
        <ul className={look.badges}>
          {item.declined ? <li className={look.badge} data-tone="issue">對方不同意</li>
            : <li className={look.badge} data-tone={leaveStatusTones[item.status]}>{leaveStatusLabels[item.status]}</li>}
          {!swap && item.late && <li className={look.badge} data-tone="neutral">補申請</li>}
        </ul>
        {range && <p className={look.itemMeta}>{range}</p>}
        <p className={look.itemMeta}>送出 <time dateTime={item.submittedAt}>{timestamp.format(new Date(item.submittedAt))}</time>
          {waiting && ` · ${waiting}`}</p>
        {item.blockReason && item.status === "submitted" && <p className={look.warning}>{item.blockReason}</p>}
      </div>
      <div className={look.itemAction}>
        <Button className={buttons.basic} data-tone="neutral" aria-label={swap ? `查看${title}` : `查看${range}的請假申請`}
          render={<PortalLink href={`/leave?case=${item.caseId}`} />}>
          <Eye size={18} aria-hidden="true" /><span>查看</span>
        </Button>
      </div>
    </li>
  )
}

function MonthLink({ month, enabled, label }: { month: string; enabled: boolean; label: "上個月" | "下個月" }) {
  const back = label === "上個月"
  const Icon = back ? ChevronLeft : ChevronRight
  const content = <>
    {back && <Icon size={20} aria-hidden="true" />}
    <span className={look.navText}>{label}</span>
    {!back && <Icon size={20} aria-hidden="true" />}
  </>
  return enabled
    ? <Button className={`${buttons.basic} ${look.navButton}`} data-tone="neutral" aria-label={label}
      render={<PortalLink href={`/leave?month=${month}`} />}>{content}</Button>
    : <Button className={`${buttons.basic} ${look.navButton}`} data-tone="neutral" aria-label={label} disabled>{content}</Button>
}

function Empty({ text }: { text: string }) {
  return <div className={look.empty}><EmptyDayArt className={look.emptyArt} /><p>{text}</p></div>
}

/** A calendar page with one day taken off, in the site's blues with the warm accent on that day. */
function LeaveArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false" data-leave-art>
      <ellipse cx="60" cy="77" rx="42" ry="5" fill="#eaf3ff" />
      <rect x="24" y="14" width="64" height="58" rx="10" fill="#fff" stroke="#81a9dc" strokeWidth="2.5" />
      <path d="M24 30h64" stroke="#b8d4f4" strokeWidth="2.5" />
      <path d="M38 9v10M74 9v10" stroke="#386da7" strokeWidth="3" strokeLinecap="round" />
      <g fill="#b8d4f4">
        <rect x="33" y="38" width="9" height="8" rx="2" /><rect x="46" y="38" width="9" height="8" rx="2" />
        <rect x="72" y="38" width="9" height="8" rx="2" /><rect x="33" y="52" width="9" height="8" rx="2" />
        <rect x="46" y="52" width="9" height="8" rx="2" /><rect x="59" y="52" width="9" height="8" rx="2" />
      </g>
      <rect x="58" y="37" width="11" height="10" rx="2.5" fill="#f6ddd2" stroke="#e4b6a2" strokeWidth="1.5" />
      <circle cx="92" cy="58" r="12" fill="#f6ddd2" stroke="#e4b6a2" strokeWidth="2" />
      <path d="M86 58h12" stroke="#2b598b" strokeWidth="2.75" strokeLinecap="round" />
      <path d="M12 46c4-4 10-4 12 2-4 4-10 3-12-2z" fill="#b8d4f4" />
    </svg>
  )
}

type Previous = {
  caseId: string
  type: LeaveType
  startsAt: string
  endsAt: string
  reason: string | null
  lateReason: string | null
  substitute: SwapPerson | null
}
type Prefill = { date: string; start: string; end: string }
type Kind = "leave" | "swap"

const kinds = [
  { value: "leave", label: "請假", Icon: CalendarMinus },
  { value: "swap", label: "調班", Icon: ArrowLeftRight },
] as const
const descriptions: Record<Kind, string> = {
  leave: "只計算班表上的上班時段，兩頭班的休息與休假日不算。",
  swap: "交換整班，對方同意並經主管核准後生效，不扣假。",
}
const nouns: Record<Kind, string> = { leave: "請假申請", swap: "調班申請" }

/**
 * The application dialog, opened from 新增申請 with 請假 and 調班 to choose from, or 修改後重新送出 when previous is a
 * returned case, which keeps its kind.
 */
export function LeaveDialog({ annual, today, workDays, route, prefill, prefillDate, initiallyOpen, previous, onDone }: {
  annual: AnnualLeaveBalance
  today: string
  workDays: MyLeaves["workDays"]
  route: LeaveRoute | LeaveFailure
  /** The shift 我的打卡紀錄 asked to take leave from. */
  prefill?: Prefill
  /** The day 我的打卡紀錄 opened the page for, which 調班 starts from when it is a work day. */
  prefillDate?: string
  initiallyOpen?: boolean
  previous?: ({ kind: "leave" } & Previous) | ({ kind: "swap" } & SwapPrevious)
  onDone(caseId: string): void
}) {
  const [open, setOpen] = useState(Boolean(initiallyOpen))
  const [kind, setKind] = useState<Kind>(previous?.kind ?? "leave")
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ caseId: string; text: string }>()
  const [formKey, setFormKey] = useState(0)
  const Icon = previous ? FilePen : CalendarPlus
  const onSent = (caseId: string, text: string) => setSent({ caseId, text })

  function close() {
    setOpen(false)
    setFormKey((key) => key + 1)
    setKind(previous?.kind ?? "leave")
    if (sent) {
      setSent(undefined)
      onDone(sent.caseId)
    }
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) setOpen(true)
      else close()
    }}>
      <LoadingFeedback message={sending ? `正在送出${nouns[kind]}…` : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="primary">
        <Icon size={18} aria-hidden="true" /><span>{previous ? "修改後重新送出" : "新增申請"}</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${look.dialog}`}>
        <div className={draft.dialogStack}>
          {sent ? <Done title={`已${previous ? "重新" : ""}送出${nouns[kind]}`} text={sent.text} /> : <>
            <DialogTitle className={draft.dialogTitle}>{previous ? "修改後重新送出" : "新增申請"}</DialogTitle>
            <DialogDescription className={draft.description}>{descriptions[kind]}</DialogDescription>
            <div className={styles.kindBody}>
              {!previous && <RadioGroup className={shared.radioGroup} aria-label="申請類型" value={kind} disabled={sending}
                onValueChange={(next) => {
                  if (next === "leave" || next === "swap") setKind(next)
                }}>
                {kinds.map(({ value, label, Icon: KindIcon }) => <label className={shared.radioOption} key={value}>
                  <Radio value={value} aria-label={label}><RadioIndicator /></Radio>
                  <KindIcon size={18} aria-hidden="true" /><span>{label}</span>
                </label>)}
              </RadioGroup>}
              {/* Both forms stay mounted so switching back keeps what was entered. */}
              {previous?.kind !== "swap" && <div className={styles.kindForm} hidden={kind !== "leave"}>
                <LeaveForm key={formKey} annual={annual} today={today} route={route} prefill={prefill}
                  previous={previous?.kind === "leave" ? previous : undefined} sending={sending} setSending={setSending} onSent={onSent} />
              </div>}
              {previous?.kind !== "leave" && <div className={styles.kindForm} hidden={kind !== "swap"}>
                <SwapForm key={formKey} today={today} workDays={workDays} route={route}
                  prefillDate={prefillDate && prefillDate >= today ? prefillDate : undefined}
                  previous={previous?.kind === "swap" ? previous : undefined} sending={sending} setSending={setSending} onSent={onSent} />
              </div>}
            </div>
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

type Values = {
  type: LeaveType | null
  startDate: string | null
  startTime: string | null
  endDate: string | null
  endTime: string | null
  reason: string
  lateReason: string
}
type Touchable = "type" | "start" | "end" | "reason" | "lateReason"
type Quoted = { key: string; span: string; quote?: LeaveQuote; error?: string }

const stampOf = (date: string | null, time: string | null) => date && time ? `${date}T${time}` : ""

function initialValues(prefill?: Prefill, previous?: Previous): Values {
  const from = previous ?? (prefill && { startsAt: prefill.start, endsAt: prefill.end })
  const start = from ? taipeiStamp(from.startsAt).split("T") : []
  const end = from ? taipeiStamp(from.endsAt).split("T") : []
  return {
    type: previous?.type ?? null,
    startDate: start[0] ?? null, startTime: start[1] ?? null, endDate: end[0] ?? null, endTime: end[1] ?? null,
    reason: previous?.reason ?? "", lateReason: previous?.lateReason ?? "",
  }
}

/** Why the period cannot be sent, from the hours the database worked out for it. */
function periodProblem(quote: LeaveQuote) {
  if (quote.missingDates.length) return `${quote.missingDates.map(dayLabel).join("、")}還沒有已生效的班表，不能請假。`
  if (quote.minutes === 0) return "這段時間沒有需要請假的上班時段。"
  if (quote.minutes < 30) return "請假時數至少 0.5 小時。"
  return undefined
}

function LeaveForm({ annual, today, route, prefill, previous, sending, setSending, onSent }: {
  annual: AnnualLeaveBalance
  today: string
  route: LeaveRoute | LeaveFailure
  prefill?: Prefill
  previous?: Previous
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, text: string): void
}) {
  const identity = useRosterIdentity()
  const id = useId()
  const [initial] = useState(() => initialValues(prefill, previous))
  const [values, setValues] = useState(initial)
  const [touched, setTouched] = useState<Partial<Record<Touchable, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const [quoted, setQuoted] = useState<Quoted>()
  const [substitute, setSubstitute] = useState<SwapPerson | null>(previous?.substitute ?? null)
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const form: LeaveForm = {
    type: values.type ?? "", startsAt: stampOf(values.startDate, values.startTime), endsAt: stampOf(values.endDate, values.endTime),
    reason: values.reason, lateReason: values.lateReason,
  }
  const span = `${form.startsAt}|${form.endsAt}`
  const quotable = leaveStamp(form.startsAt) && leaveStamp(form.endsAt) && form.endsAt > form.startsAt
  // The hours and shifts depend on the period only, so they stay shown while a 代班人 is checked.
  const spanned = quotable && quoted?.span === span ? quoted : undefined
  const quote = spanned?.quote
  // A 代班人 covers one whole shift that has not started its day yet.
  const shift = quote?.shifts.length === 1 && quote.shifts[0].whole && quote.shifts[0].date >= today ? quote.shifts[0] : undefined
  const cover = shift ? substitute : null
  const key = `${span}|${cover?.employeeId ?? ""}`
  const current = spanned && quoted?.key === key ? quoted : undefined
  const covered = cover ? current?.quote?.substitute ?? undefined : undefined
  // A start or end off the half hour is fine when it is the start or end of a shift the leave meets.
  const allowed = [
    ...(quote?.shifts.flatMap((shift) => [taipeiStamp(shift.start), taipeiStamp(shift.end)]) ?? []),
    ...(prefill ? [taipeiStamp(prefill.start), taipeiStamp(prefill.end)] : []),
  ]
  const now = new Date()
  const problems = leaveProblems(form, now, today, allowed)
  if (values.type === "annual" && !problems.type) {
    const annualIssue = annualProblem(annual, quote?.minutes ?? 0)
    if (annualIssue) problems.type = annualIssue
  }
  const period = quote ? periodProblem(quote) : undefined
  const late = leaveStamp(form.startsAt) && isLateLeave(form.startsAt, now)
  const touchedKey = { type: "type", startsAt: "start", endsAt: "end", reason: "reason", lateReason: "lateReason" } as const
  const shown = (field: keyof typeof touchedKey) => (attempted || touched[touchedKey[field]]) ? problems[field] : undefined
  const dirty = JSON.stringify(values) !== JSON.stringify(initial) || substitute?.employeeId !== previous?.substitute?.employeeId
  const coverId = cover?.employeeId

  // The shifts and hours of the period, worked out by the database once typing stops.
  useEffect(() => {
    if (!quotable) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const result = await postLeave<LeaveQuote>({
          action: "leaveQuote", startsAt: form.startsAt, endsAt: form.endsAt, ...(coverId !== undefined && { substituteId: coverId }),
        }, identity, controller.signal)
        setQuoted("error" in result ? { key, span, error: result.error } : { key, span, quote: result })
      } catch {
        // A newer period replaced this one.
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, span, quotable, identity, form.startsAt, form.endsAt, coverId])

  function change(next: Partial<Values>, touch?: Touchable) {
    setValues((now) => ({ ...now, ...next }))
    if (touch) setTouched((now) => ({ ...now, [touch]: true }))
    setError("")
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      const target = fields.current?.querySelector<HTMLElement>(
        "[data-problem] [data-slot='date-input-segment']:not([data-type='literal']), [data-problem] [data-slot='time-input-segment']:not([data-type='literal']), [data-problem] textarea, [data-problem] button")
      target?.focus()
    })
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setAttempted(true)
    setError("")
    if (Object.keys(problems).length) {
      focusFirstProblem()
      return
    }
    const coverIssue = cover && (current ? current.error ?? covered?.problem ?? undefined : "正在確認代班人，請稍候再送出。")
    if (period || coverIssue) {
      setError(period ?? coverIssue ?? "")
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const type = values.type as LeaveType
    const reason = trimLeaveText(values.reason)
    const lateReason = late ? trimLeaveText(values.lateReason) : ""
    const body: LeavePost = {
      action: "leaveSubmit", type, startsAt: form.startsAt, endsAt: form.endsAt,
      ...(reason && { reason }), ...(lateReason && { lateReason }), ...(previous && { previousCaseId: previous.caseId }),
      ...(cover && { substituteId: cover.employeeId }),
    }
    setSending(true)
    const result = await postLeave<{ caseId: string }>(body, identity)
    setSending(false)
    if ("error" in result || !result.caseId) {
      setError("error" in result ? result.error : unavailable)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const first = "error" in route ? undefined : route.steps.find((step) => step.action === "approve" && step.employee)
    const amount = quote ? ` ${formatLeaveHours(quote.minutes)}` : ""
    onSent(result.caseId, `${leaveRangeLabel(stampMoment(form.startsAt), stampMoment(form.endsAt))}的${leaveTypeLabels[type]}${amount}已送出`
      + `${cover ? `，等 ${cover.name} 同意代班後再由主管簽核` : first ? `，由 ${first.employee} 簽核` : ""}。可在「我的申請」查看進度。`)
  }

  return <>
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <p ref={formError} tabIndex={-1} className="notice error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />{error}</p>}
        <Field name="type" invalid={shown("type") ? true : undefined} className={shared.field} data-problem={shown("type") ? "" : undefined}>
          <FieldLabel className={panel.label}>假別<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Select items={typeItems} value={values.type} placeholder="請選擇假別" required presentation="auto"
            onValueChange={(next) => change({ type: next as LeaveType | null }, "type")}>
            <SelectTrigger className={`${panel.trigger} ${styles.type}`}>
              <SelectValue className={panel.triggerValue} />
              <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
              {typeItems.map((item) => (
                <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
                  <span className={panel.value}>{item.label}</span>
                  <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {values.type === "annual" && annual.set && annual.availableMinutes !== null && !shown("type") &&
            <p className={styles.hint}>特休可再申請 {formatLeaveHours(annual.availableMinutes)}</p>}
          {shown("type") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("type")}</FieldError>}
        </Field>
        <Moment id={`${id}-start`} label="開始" problem={shown("startsAt")} date={values.startDate} time={values.startTime}
          onTouch={() => setTouched((now) => ({ ...now, start: true }))}
          onDate={(startDate) => change({ startDate, ...(!values.endDate && startDate && { endDate: startDate }) })}
          onTime={(startTime) => change({ startTime }, values.startDate && startTime ? "start" : undefined)} />
        <Moment id={`${id}-end`} label="結束" problem={shown("endsAt")} date={values.endDate} time={values.endTime}
          onTouch={() => setTouched((now) => ({ ...now, end: true }))}
          onDate={(endDate) => change({ endDate })}
          onTime={(endTime) => change({ endTime }, values.endDate && endTime ? "end" : undefined)} />
        {quotable && <QuotePanel quoted={spanned} period={period} />}
        {shift && <PersonPicker date={shift.date} purpose="substitute" value={substitute} onChange={(person) => {
          setSubstitute(person)
          setError("")
        }} />}
        {cover && <div className={styles.quote} role="status" aria-live="polite">
          <strong className={panel.label}>代班後的班表</strong>
          {!current && <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在確認代班人…</p>}
          {current?.error && <p className={look.warning}>{current.error}</p>}
          {covered && <RosterChanges changes={covered.changes} />}
          {covered?.problem && <p className={look.warning}>{covered.problem}</p>}
        </div>}
        <Field name="reason" invalid={shown("reason") ? true : undefined} className={shared.field}
          data-problem={shown("reason") ? "" : undefined}>
          <FieldLabel className={panel.label}>請假說明</FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize value={values.reason}
            placeholder={`例如看診、家中有事，最多 ${leaveTextLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, reason: true }))}
            onChange={(event) => change({ reason: event.target.value })} />
          {shown("reason") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("reason")}</FieldError>}
        </Field>
        {late && <Field name="lateReason" invalid={shown("lateReason") ? true : undefined} className={shared.field}
          data-problem={shown("lateReason") ? "" : undefined}>
          <FieldLabel className={panel.label}>補申請原因<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize required value={values.lateReason}
            placeholder={`請假已開始，請說明未事先申請的原因，最多 ${leaveTextLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, lateReason: true }))}
            onChange={(event) => {
              const lateReason = event.target.value
              change({ lateReason }, trimLeaveText(lateReason) ? "lateReason" : undefined)
            }} />
          {shown("lateReason") &&
            <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("lateReason")}</FieldError>}
        </Field>}
        <RoutePreview route={cover && !("error" in route) ? withConfirmStep(route, cover) : route} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="primary" disabled={sending} focusableWhenDisabled>
          <Send size={18} aria-hidden="true" /><span>{previous ? "重新送出" : "送出申請"}</span>
        </Button>
      </div>
    </form>
  </>
}

/** The date and time a leave starts or ends; the field counts as touched once both are in or focus leaves it. */
function Moment({ id, label, problem, date, time, onTouch, onDate, onTime }: {
  id: string
  label: "開始" | "結束"
  problem?: string
  date: string | null
  time: string | null
  onTouch(): void
  onDate(value: string | null): void
  onTime(value: string | null): void
}) {
  return (
    <fieldset className={styles.moment} data-problem={problem ? "" : undefined} aria-describedby={problem ? `${id}-error` : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onTouch()
      }}>
      <legend className={panel.label}>{label}時間<span className="required-mark" aria-hidden="true">*</span></legend>
      <div className={styles.momentParts}>
        <DateInput className={`${draft.note} ${styles.date}`} locale="zh-TW" value={date} required aria-label={`${label}日期`}
          onValueChange={onDate} />
        <TimeInput className={`${draft.note} ${look.time}`} locale="zh-TW" hourCycle={24} value={time} required aria-label={`${label}時間`}
          onValueChange={onTime} />
      </div>
      {problem && <p id={`${id}-error`} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</p>}
    </fieldset>
  )
}

/** The shifts the period meets and the hours each gives, kept up to date as the period changes. */
function QuotePanel({ quoted, period }: { quoted?: Quoted; period?: string }) {
  let content: ReactNode
  if (!quoted) content = <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在計算請假時數…</p>
  else if (quoted.error) content = <p className={look.warning}>{quoted.error}</p>
  else if (quoted.quote) {
    const { minutes, shifts, missingDates } = quoted.quote
    content = <>
      {missingDates.length === 0 && <p className={styles.quoteTotal}>共 <strong>{formatLeaveHours(minutes)}</strong></p>}
      {shifts.length > 0 && <ul className={styles.quoteShifts}>{shifts.map((shift) => <QuoteShift key={shift.date} shift={shift} />)}</ul>}
      {period && <p className={look.warning}>{period}</p>}
    </>
  }
  return (
    <div className={styles.quote} role="status" aria-live="polite">
      <strong className={panel.label}>受影響班次</strong>
      {content}
    </div>
  )
}

function QuoteShift({ shift }: { shift: LeaveShift }) {
  return <li>
    <span>{leaveShiftLabel(shift)}</span>
    <span className={look.badge} data-tone={shift.whole ? "notice" : "neutral"}>{shift.whole ? "整班 " : ""}{formatLeaveHours(shift.minutes)}</span>
  </li>
}

/**
 * What a leave asks for: the type, the time, the shifts it took hours from when it was sent, the 代班人 and why. The
 * 代班人 sees 請假 for the type, and is told whose shift it is.
 */
export function LeaveContent({ leave, applicant }: { leave: LeaveRequestBody; applicant?: LeaveCase["applicant"] }) {
  const { annual, substitute } = leave
  return (
    <dl className={look.facts}>
      {applicant && <div><dt>申請人</dt><dd>{[applicant.name, applicant.unit].filter(Boolean).join("・")}</dd></div>}
      <div><dt>假別</dt><dd>{leave.type ? leaveTypeLabels[leave.type] : "請假"}</dd></div>
      <div><dt>時間</dt><dd>{leaveRangeLabel(leave.startsAt, leave.endsAt)}</dd></div>
      <div><dt>時數</dt><dd>{formatLeaveHours(leave.minutes)}</dd></div>
      <div><dt>受影響班次</dt><dd>{leave.shifts.length
        ? <ul className={styles.quoteShifts}>{leave.shifts.map((shift) => <QuoteShift key={shift.date} shift={shift} />)}</ul> : "沒有"}</dd></div>
      {substitute && <div><dt>代班人</dt><dd>{[substitute.name, substitute.unit].filter(Boolean).join("・")}
        <RosterChanges changes={substitute.changes} /></dd></div>}
      {annual && annual.balanceMinutes !== null && <div><dt>特休</dt><dd>餘額 {formatLeaveHours(annual.balanceMinutes)}
        {annual.afterMinutes !== null && `，核准後剩 ${formatLeaveHours(annual.afterMinutes)}`}</dd></div>}
      {leave.reason && <div><dt>請假說明</dt><dd>{leave.reason}</dd></div>}
      {leave.lateReason && <div><dt>補申請原因</dt><dd>{leave.lateReason}</dd></div>}
    </dl>
  )
}

/**
 * The actions on a leave or 調班 case: the applicant withdraws it before anyone acted, or changes and sends it again after
 * a return; the colleague asked to swap or cover agrees or declines while it waits for them.
 */
export function LeaveCaseActions({ detail, annual, today, workDays, route }: {
  detail: LeaveCase | SwapCase
  annual?: AnnualLeaveBalance
  today?: string
  workDays?: MyLeaves["workDays"]
  route: LeaveRoute | LeaveFailure
}) {
  const router = useRouter()
  const [moving, startMove] = useTransition()
  const [notice, setNotice] = useState("")
  const kind: Kind = detail.type === "shift_swap" ? "swap" : "leave"
  const previous = !detail.canResubmit ? undefined : detail.type === "shift_swap"
    ? { kind: "swap" as const, caseId: detail.caseId, ...detail.swap }
    : detail.leave.type && {
      kind: "leave" as const, caseId: detail.caseId, type: detail.leave.type, startsAt: detail.leave.startsAt,
      endsAt: detail.leave.endsAt, reason: detail.leave.reason, lateReason: detail.leave.lateReason,
      substitute: detail.leave.substitute && { ...detail.leave.substitute, unit: detail.leave.substitute.unit ?? "" },
    }
  return (
    <div className={look.actions}>
      <LoadingFeedback message={moving ? `正在開啟${nouns[kind]}…` : undefined} />
      <div className={styles.status} role="status">{notice && <p className="notice info">{notice}</p>}</div>
      {detail.canWithdraw && <WithdrawAction caseId={detail.caseId} kind={kind} onDone={() => startMove(() => router.refresh())} />}
      {previous && annual && today && workDays && <LeaveDialog annual={annual} today={today} workDays={workDays} route={route}
        previous={previous} onDone={(caseId) => startMove(() => router.push(`/leave?case=${caseId}`))} />}
      {detail.canConfirm && <SwapDecision caseId={detail.caseId} kind={kind === "swap" ? "swap" : "substitute"}
        subject={kind === "swap" ? `${detail.applicant.name} 想和你調班` : `${detail.applicant.name} 請你代班`} onDone={setNotice} />}
    </div>
  )
}

function WithdrawAction({ caseId, kind, onDone }: { caseId: string; kind: Kind; onDone(): void }) {
  const identity = useRosterIdentity()
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  const safe = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    setError("")
    if (done) {
      setDone(false)
      onDone()
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setSending(true)
    const result = await postLeave<object>({ action: "leaveWithdraw", caseId }, identity)
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <Done title={`已取回${nouns[kind]}`} text={kind === "swap" ? "班表維持原樣，可以修改後重新申請。" : "這段時間可以修改後重新申請。"} />
  else content = <>
    <DialogTitle className={draft.dialogTitle}>確認取回</DialogTitle>
    <DialogDescription className={draft.description}>{kind === "swap" ? "取回後這件調班不再處理，可以重新申請。" : "取回後這件申請不再簽核，這段時間可以重新申請。"}</DialogDescription>
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} aria-busy={sending}>
      <div className={draft.fields}>
        {error && <p ref={formError} tabIndex={-1} className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{error}</p>}
      </div>
      <div className={shared.formActions}>
        <DialogClose ref={safe} render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="neutral" disabled={sending} focusableWhenDisabled>
          <Undo2 size={18} aria-hidden="true" /><span>確認取回</span>
        </Button>
      </div>
    </form>
  </>

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) setOpen(true)
      else close()
    }}>
      <LoadingFeedback message={sending ? `正在取回${nouns[kind]}…` : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Undo2 size={18} aria-hidden="true" /><span>取回</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => safe.current}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}
