"use client"

import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { ArrowLeftRight, CalendarMinus, CalendarPlus, Check, ChevronDown, CircleAlert, ClipboardList, Eye, FilePen, LoaderCircle, Send,
  Undo2, X } from "lucide-react"
import { dayLabel } from "../lib/attendance"
import {
  annualProblem, formatLeaveHours, isLateLeave, leaveProblems, leaveRangeLabel, leaveShiftLabel, leaveStamp, leaveStatusLabels,
  leaveStatusTones, leaveTextLimit, leaveTypeLabels, leaveTypes, trimLeaveText, type AnnualLeaveBalance,
  type LeaveApplication, type LeaveCase, type LeaveFailure, type LeaveForm, type LeavePost, type LeaveQuote, type LeaveRequestBody,
  type LeaveRoute, type LeaveShift, type LeaveType, type MyLeaves,
} from "../lib/leave-request"
import type { LeaveUnitCalendar } from "../lib/leave-calendar-db"
import { initialLeaveValues, leaveDayLabel, leaveEndChoices, leaveStartChoices, type LeaveDay, type TimeChoice } from "../lib/leave-times"
import { applicationTitle, waitingText, withConfirmStep, type SwapCase, type SwapPerson } from "../lib/shift-swap"
import { useRosterIdentity } from "./admin-identity-controls"
import { EmptyDayArt } from "./calendar-art"
import { LeaveCalendar } from "./leave-calendar"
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
 * One month of 請假/調班 for the signed-in employee or the person an administrator switched to: 特休 and the month's leave
 * in one row with the way to ask for leave or a 調班, what colleagues asked this employee to agree to, the unit's
 * calendar and the requests in the month.
 */
export function LeaveRequests({ data, route, unit }: { data: MyLeaves; route: LeaveRoute | LeaveFailure; unit?: LeaveUnitCalendar }) {
  const { month, today, firstMonth, lastMonth, annual, monthMinutes, applications, confirmations, workDays, leaveDays, prefill } = data
  const router = useRouter()
  const root = useRef<HTMLDivElement>(null)
  const lists = useRef<HTMLDivElement>(null)
  const [refreshing, startRefresh] = useTransition()
  const [notice, setNotice] = useState("")
  const [date, setDate] = useState(() => prefill?.date.startsWith(month + "-") ? prefill.date
    : today.startsWith(month + "-") ? today : `${month}-01`)
  const opened = Boolean(prefill && "start" in prefill)

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(lists.current, { xPercent: 6 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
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
      <section className={`${panel.panel} ${styles.summary}`} aria-label="請假摘要">
        <dl className={look.stats}>
          <div data-stat><dt>特休餘額</dt><dd>{annual.set && annual.balanceMinutes !== null
            ? <><span className={look.big}>{hours(annual.balanceMinutes)}</span> 小時</> : <span className={styles.unset}>未設定</span>}</dd></div>
          <div data-stat><dt>{Number(month.slice(5))} 月請假</dt><dd><span className={look.big}>{hours(monthMinutes)}</span> 小時</dd></div>
        </dl>
        <div className={styles.apply} data-stat>
          <LeaveDialog annual={annual} today={today} workDays={workDays} leaveDays={leaveDays} month={month} route={route}
            date={opened ? prefill?.date : date} initiallyOpen={opened} onDone={() => startRefresh(() => router.refresh())} />
        </div>
      </section>

      <div className={styles.status} role="status">{notice && <p className="notice info">{notice}</p>}</div>
      <SwapConfirmations items={confirmations} onDone={done} />

      {prefill && "problem" in prefill && <p className="notice info">{dayLabel(prefill.date)}：{prefill.problem}</p>}

      <div ref={lists} className={look.lists}>
        <LeaveCalendar month={month} today={today} firstMonth={firstMonth} lastMonth={lastMonth} unit={unit} date={date}
          onDate={setDate} />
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

/** The 特休 still being approved and the hours that can be asked for, shown once 特休 is chosen. */
function annualHint(annual: AnnualLeaveBalance) {
  if (!annual.set || annual.availableMinutes === null) return ""
  return annual.pendingMinutes > 0
    ? `特休簽核中 ${formatLeaveHours(annual.pendingMinutes)}，可再申請 ${formatLeaveHours(annual.availableMinutes)}`
    : `特休可再申請 ${formatLeaveHours(annual.availableMinutes)}`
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

function Empty({ text }: { text: string }) {
  return <div className={look.empty}><EmptyDayArt className={look.emptyArt} /><p>{text}</p></div>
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
export function LeaveDialog({ annual, today, workDays, leaveDays, month, route, date, initiallyOpen, previous, onDone }: {
  annual: AnnualLeaveBalance
  today: string
  workDays: MyLeaves["workDays"]
  /** The days a leave can start or end on; missing while the database does not list them yet. */
  leaveDays?: LeaveDay[]
  /** The month a leave starts in. */
  month: string
  route: LeaveRoute | LeaveFailure
  /** The day chosen on the calendar or by 我的打卡紀錄: a leave opens on its whole shift, a 調班 starts from it. */
  date?: string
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
                <LeaveForm key={`${formKey}-${date ?? ""}`} annual={annual} today={today} route={route} leaveDays={leaveDays}
                  month={month} date={date} previous={previous?.kind === "leave" ? previous : undefined} sending={sending} setSending={setSending} onSent={onSent} />
              </div>}
              {previous?.kind !== "leave" && <div className={styles.kindForm} hidden={kind !== "swap"}>
                <SwapForm key={`${formKey}-${date ?? ""}`} today={today} workDays={workDays} route={route}
                  prefillDate={date && date >= today ? date : undefined}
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
  start: string | null
  endDate: string | null
  end: string | null
  reason: string
  lateReason: string
}
type Touchable = "type" | "start" | "end" | "reason" | "lateReason"
type Quoted = { key: string; span: string; quote?: LeaveQuote; error?: string }

function initialValues(startDays: LeaveDay[], allDays: LeaveDay[], date?: string, previous?: Previous): Values {
  return {
    type: previous?.type ?? null,
    ...initialLeaveValues(startDays, allDays, previous ? { previous } : { date }),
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

function LeaveForm({ annual, today, route, leaveDays, month, date, previous, sending, setSending, onSent }: {
  annual: AnnualLeaveBalance
  today: string
  route: LeaveRoute | LeaveFailure
  leaveDays?: LeaveDay[]
  month: string
  date?: string
  previous?: Previous
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, text: string): void
}) {
  const identity = useRosterIdentity()
  const id = useId()
  const allDays = leaveDays ?? []
  // A leave starts on a work day of the month and may end on any later work day.
  const startDays = allDays.filter((day) => day.date.startsWith(month + "-"))
  const [initial] = useState(() => initialValues(startDays, allDays, date, previous))
  const [values, setValues] = useState(initial)
  const [touched, setTouched] = useState<Partial<Record<Touchable, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const [quoted, setQuoted] = useState<Quoted>()
  const [substitute, setSubstitute] = useState<SwapPerson | null>(previous?.substitute ?? null)
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const form: LeaveForm = {
    type: values.type ?? "", startsAt: values.start ?? "", endsAt: values.end ?? "",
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
  const startDay = allDays.find((day) => day.date === values.startDate)
  const endDay = allDays.find((day) => day.date === values.endDate)
  const startChoices = startDay ? leaveStartChoices(startDay) : []
  const endChoices = endDay ? leaveEndChoices(endDay, values.start ?? undefined) : []
  // Later days whose shift still has a time after the start.
  const endDays = values.start ? allDays.filter((day) => day.date >= (values.startDate ?? "")
    && leaveEndChoices(day, values.start ?? undefined).length) : []
  // A start or end off the half hour is fine when it is the start or end of a shift, as the choices offer it.
  const allowed = [...startChoices, ...endChoices].map((item) => item.stamp)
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

  const dayOf = (value: string | null) => allDays.find((day) => day.date === value)

  // A new start day takes its whole shift; a later end, the end of that day's shift.
  function chooseStartDay(value: string | null) {
    const day = dayOf(value)
    if (!day) return
    change({ startDate: day.date, start: leaveStartChoices(day)[0]?.stamp ?? null, endDate: day.date,
      end: leaveEndChoices(day).at(-1)?.stamp ?? null }, "start")
  }

  function chooseStart(value: string | null) {
    if (!value) return
    const keep = values.end && values.end > value
    const day = keep ? undefined : dayOf(values.endDate && values.endDate >= (values.startDate ?? "") ? values.endDate : values.startDate)
    change({ start: value, ...(!keep && { end: day ? leaveEndChoices(day, value).at(-1)?.stamp ?? null : null }) }, "start")
  }

  function chooseEndDay(value: string | null) {
    const day = dayOf(value)
    if (!day) return
    change({ endDate: day.date, end: leaveEndChoices(day, values.start ?? undefined).at(-1)?.stamp ?? null }, "end")
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      const target = fields.current?.querySelector<HTMLElement>("[data-problem] button, [data-problem] textarea")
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
          {values.type === "annual" && annualHint(annual) && !shown("type") && <p className={styles.hint}>{annualHint(annual)}</p>}
          {shown("type") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("type")}</FieldError>}
        </Field>
        {!leaveDays && <p className="notice error">暫時無法讀取可請假的日子，請稍後再試。</p>}
        <Moment id={`${id}-start`} label="開始" problem={shown("startsAt")} days={startDays} date={values.startDate}
          dayPlaceholder={startDays.length ? "請選擇日期" : "這個月沒有可以請假的班"} times={startChoices} time={values.start}
          onTouch={() => setTouched((now) => ({ ...now, start: true }))} onDate={chooseStartDay} onTime={chooseStart} />
        <Moment id={`${id}-end`} label="結束" problem={shown("endsAt")} days={endDays} date={values.endDate}
          dayPlaceholder={values.start ? "請選擇日期" : "請先選開始時間"} times={endChoices} time={values.end}
          onTouch={() => setTouched((now) => ({ ...now, end: true }))} onDate={chooseEndDay}
          onTime={(end) => change({ end }, end ? "end" : undefined)} />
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

/** The day and time a leave starts or ends, each picked from what the roster allows; touched once focus leaves both. */
function Moment({ id, label, problem, days, date, dayPlaceholder, times, time, onTouch, onDate, onTime }: {
  id: string
  label: "開始" | "結束"
  problem?: string
  days: LeaveDay[]
  date: string | null
  dayPlaceholder: string
  times: TimeChoice[]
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
        <Choice label={`${label}日期`} className={styles.dayChoice} value={date} placeholder={dayPlaceholder} onChange={onDate}
          items={days.map((day) => ({ value: day.date, label: leaveDayLabel(day) }))} />
        <Choice label={label} className={styles.timeChoice} value={time} placeholder={date ? "沒有可選的時間" : "時間"} onChange={onTime}
          items={times.map((item) => ({ value: item.stamp, label: item.label }))} />
      </div>
      {problem && <p id={`${id}-error`} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</p>}
    </fieldset>
  )
}

/** A single choice from a list, as a sheet on small touch screens; without choices it explains why in its placeholder. */
function Choice({ label, items, value, placeholder, className, onChange }: {
  label: string
  items: { value: string; label: string }[]
  value: string | null
  placeholder: string
  className?: string
  onChange(value: string | null): void
}) {
  return (
    <Select items={items} value={value} placeholder={placeholder} required presentation="auto" disabled={!items.length}
      onValueChange={(next) => onChange(typeof next === "string" ? next : null)}>
      <SelectTrigger className={`${panel.trigger} ${className ?? ""}`} aria-label={label}>
        <SelectValue className={panel.triggerValue} />
        <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => (
          <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
            <span className={panel.value}>{item.label}</span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
export function LeaveCaseActions({ detail, annual, today, workDays, leaveDays, month, route }: {
  detail: LeaveCase | SwapCase
  annual?: AnnualLeaveBalance
  today?: string
  workDays?: MyLeaves["workDays"]
  leaveDays?: LeaveDay[]
  /** The month the case is in, where a leave sent again starts. */
  month: string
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
      {previous && annual && today && workDays && <LeaveDialog annual={annual} today={today} workDays={workDays} leaveDays={leaveDays} month={month}
        route={route} previous={previous} onDone={(caseId) => startMove(() => router.push(`/leave?case=${caseId}`))} />}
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
