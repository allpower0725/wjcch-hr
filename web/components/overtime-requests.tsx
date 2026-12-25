"use client"

import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { CircleAlert, Eye, FilePen, Fingerprint, LoaderCircle, Send, Timer, Undo2, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { clock, dayLabel, monthLabel } from "../lib/attendance"
import type { OvertimeAttention } from "../lib/attention-items"
import {
  compensationLabels, compensationSplit, defaultOvertimeTimes, formatMinutes, isOvertimeTime, newOvertimeForm, overtimeDate, overtimeDateGroups, overtimeDateProblem, overtimeEnd, overtimePeriod,
  overtimeProblems, overtimeReasonLimit, overtimeShiftLabel, resultText, type Compensation, type OvertimeApplication, type OvertimeCase,
  type OvertimeDay, type OvertimeFailure, type OvertimeForm, type OvertimeMonth, type OvertimePost, type OvertimeQuote, type OvertimeRoute,
} from "../lib/overtime"
import { correctionStatusLabels, correctionStatusTones, taipeiClock, trimCorrectionReason } from "../lib/punch-correction"
import { offsetDate, offsetMonth } from "../lib/roster-calendar"
import { useRosterIdentity } from "./admin-identity-controls"
import { AttentionItem, AttentionList } from "./attention-items"
import { Choice } from "./leave-requests"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { PeriodNav } from "./period-nav"
import { OvertimeArt } from "./overtime-art"
import { CompensationBadge, UsageMeter, UsageMeters, UsageNotice } from "./overtime-content"
import { DropAction, OnlyDrop } from "./drop-request"
import { ConfirmHead, NextStep, ResultView, type Fact, type Message } from "./message"
import { RoutePreview } from "./punch-corrections"
import { TimePart } from "./shift-segment-fields"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import wait from "./leave-requests.module.css"
import styles from "./overtime.module.css"

gsap.registerPlugin(useGSAP)

const unavailable = "無法確認加班申請是否已處理，請重新載入查看後再試。"
const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"))
const minutes = Array.from({ length: 12 }, (_, index) => String(index * 5).padStart(2, "0"))
const compensations = ["comp_leave", "pay"] as const satisfies readonly Compensation[]

let lastShown: { month: string; from?: string; at: number } | undefined

/** 1 or -1 when the month was just turned forward or back, so the list slides in from that side; 0 on first load. */
function slideDirection(month: string) {
  const now = performance.now()
  if (lastShown?.month !== month) lastShown = { month, from: lastShown?.month, at: now }
  const { from, at } = lastShown
  if (!from || now - at > 1500) return 0
  return month > from ? 1 : -1
}

/** Throws only when the request was given up for a newer one. */
async function postOvertime<T>(body: OvertimePost, identity: string, signal?: AbortSignal): Promise<T | { error: string }> {
  try {
    const response = await fetch("/api/overtime", {
      method: "POST",
      headers: { "Content-Type": "application/json", [rosterIdentityHeader]: identity },
      body: JSON.stringify(body),
      signal,
    })
    const result = await response.json().catch(() => null)
    signal?.throwIfAborted()
    if (!response.ok || !result) return { error: result?.error || unavailable }
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    return { error: unavailable }
  }
}

/** The page's main action, in its header: the dialog opens by itself on the day 打卡紀錄 asked for when that day can be asked for. */
export function NewOvertime({ data, route, date }: { data: OvertimeMonth; route: OvertimeRoute | OvertimeFailure; date?: string }) {
  const router = useRouter()
  const [refreshing, startRefresh] = useTransition()
  const on = date && !overtimeDateProblem(date, data) ? date : undefined
  return <>
    <LoadingFeedback message={refreshing ? "正在更新加班申請…" : undefined} />
    <OvertimeDialog days={data.days} dates={overtimeDateGroups(data)} exempt={data.exempt} route={route} date={on}
      initiallyOpen={Boolean(on)} onDone={() => startRefresh(() => router.refresh())} />
  </>
}

/**
 * One month of 加班申請 for the signed-in employee or the person an administrator switched to, in one card: the month to
 * turn, what its approved overtime came to and how much of its limit is used, then its requests. Returned ones that can be
 * sent again come before it.
 */
export function OvertimeRequests({ data, attention, date }: {
  data: OvertimeMonth
  attention: OvertimeAttention[]
  /** The day 打卡紀錄 asked for: the page says why it cannot be asked for. */
  date?: string
}) {
  const { month, firstMonth, lastMonth, hasAccount, exempt, summary, applications } = data
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const problem = date && overtimeDateProblem(date, data)
  const split = compensationSplit(summary)

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(list.current, { xPercent: 6 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
      gsap.from("[data-overtime-art]", {
        scale: 0.88, opacity: 0, duration: 0.5, ease: "back.out(1.7)", transformOrigin: "50% 60%", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [month] })

  return (
    <div ref={root} className={`${look.layout} ${styles.area}`}>
      {date && problem && <Notice tone="info" text={dayLabel(date)} more={problem} />}
      {exempt ? <Notice tone="info" text="您不需打卡，請在加班結束後申請，核准後以核准時段認列。" />
        : !hasAccount && <Notice tone="error" text="尚未設定打卡帳號" more="核准後無法認列加班時數，請洽系統管理者" />}

      <AttentionList>{attention.map((item) => <ReturnedItem key={item.caseId} item={item} />)}</AttentionList>

      <section className={`${panel.panel} ${styles.card}`} aria-labelledby="overtime-month">
        <header className={styles.head}>
          <OvertimeArt className={styles.art} />
          <h2 className="sr-only" id="overtime-month">{monthLabel(month)}</h2>
          <PeriodNav className={styles.period} label="加班月份" value={month} today={data.today} min={firstMonth} max={lastMonth}
            href={(target) => `/overtime?month=${target}`} />
          <p className={styles.total} data-stat>
            <span className={styles.quiet}>認列</span> <BigMinutes minutes={summary.countedMinutes} />
            {split && <span className={styles.quiet}>（{split}）</span>}
          </p>
          <div className={styles.limit} data-stat>
            <UsageMeter label="每月上限（含簽核）" minutes={summary.limitMinutes} limit={summary.monthLimit}
              over={summary.limitMinutes > summary.monthLimit} />
          </div>
        </header>
        <div ref={list} className={styles.list}>
          {applications.length === 0 ? <p className={styles.none}>這個月還沒有加班申請</p>
            : <ul className={look.items}>{applications.map((item) => <ApplicationItem key={item.caseId} item={item} today={data.today} />)}</ul>}
        </div>
      </section>
    </div>
  )
}

/** 12 小時 47 分 with large figures; 0 小時 without any. */
function BigMinutes({ minutes: total }: { minutes: number }) {
  const whole = Math.floor(total / 60)
  const rest = total % 60
  return <>
    {(whole > 0 || rest === 0) && <><span className={styles.figure}>{whole}</span> 小時</>}
    {whole > 0 && rest > 0 && " "}
    {rest > 0 && <><span className={styles.figure}>{rest}</span> 分</>}
  </>
}

/** Returned overtime that can still be sent again, opened where it can be changed. */
function ReturnedItem({ item }: { item: OvertimeAttention }) {
  const title = overtimePeriod(item.startsAt, item.endsAt)
  return (
    <AttentionItem icon={Timer} title={title} badges={[{ label: "已退回", tone: "issue" }]} tags={<CompensationBadge value={item.compensation} />}
      reason={item.reason}
      action={
        <Button className={buttons.basic} data-tone="primary" aria-label={`修改後重新送出，${title}的加班`}
          render={<PortalLink href={`/overtime?case=${item.caseId}`} />}>
          <FilePen size={18} aria-hidden="true" /><span>修改後重新送出</span>
        </Button>
      } />
  )
}

function ApplicationItem({ item, today }: { item: OvertimeApplication; today: string }) {
  const { startsAt, endsAt, status, result } = item
  const title = overtimePeriod(startsAt, endsAt)
  const counted = status === "approved" && result ? resultText(result, startsAt, endsAt) : undefined
  const badge = counted ?? { label: correctionStatusLabels[status], tone: correctionStatusTones[status], notes: [] }
  const meta = [`申請 ${formatMinutes(item.minutes)}`, ...(status === "submitted" && item.assignee ? [`目前簽核人 ${item.assignee}`] : []),
    ...badge.notes]
  // 補打卡 takes this month and the last.
  const correctable = result?.state === "missing" && result.apply.length > 0 && item.workDate >= offsetMonth(today.slice(0, 7), -1)
  return (
    <li className={look.item} data-tone={result?.state === "missing" ? "issue" : undefined}>
      <span className={look.itemIcon}><Timer size={20} aria-hidden="true" /></span>
      <div className={look.itemBody}>
        <div className={styles.itemHead}>
          <h3 className={look.itemTitle}>{title}</h3>
          <ul className={look.badges}>
            <li className={look.badge} data-tone={badge.tone}>{badge.label}</li>
            <CompensationBadge value={item.compensation} />
            {item.late && <li className={look.badge} data-tone="neutral">事後補申請</li>}
          </ul>
        </div>
        <p className={look.itemMeta}>{meta.join(" · ")}</p>
        {item.blockReason && status === "submitted" && <p className={look.warning}>{item.blockReason}</p>}
      </div>
      <div className={`${look.itemAction} ${styles.actions}`}>
        {correctable && <Button className={buttons.basic} data-tone="neutral" aria-label={`補打卡，${title}的加班`}
          render={<PortalLink href={`/corrections?month=${item.workDate.slice(0, 7)}&overtime=${item.caseId}`} />}>
          <Fingerprint size={18} aria-hidden="true" /><span>補打卡</span>
        </Button>}
        <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${title}的加班申請`}
          render={<PortalLink href={`/overtime?case=${item.caseId}`} />}>
          <Eye size={18} aria-hidden="true" /><span>查看</span>
        </Button>
      </div>
    </li>
  )
}

type DateGroups = ReturnType<typeof overtimeDateGroups>
type Previous = { caseId: string; startsAt: string; endsAt: string; compensation: Compensation; reason: string }

/** The application dialog, opened from 新增申請, or 修改後重新送出 when previous is a returned case. */
export function OvertimeDialog({ days, dates = [], exempt, route, date, initiallyOpen, previous, onDone }: {
  days: OvertimeDay[]
  /** The days a new request can take; a returned one keeps its own. */
  dates?: DateGroups
  exempt?: boolean
  route: OvertimeRoute | OvertimeFailure
  date?: string
  initiallyOpen?: boolean
  previous?: Previous
  onDone(caseId: string): void
}) {
  const [open, setOpen] = useState(Boolean(initiallyOpen))
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ caseId: string; message: Message }>()
  const [formKey, setFormKey] = useState(0)
  const Icon = previous ? FilePen : Timer

  function close() {
    setOpen(false)
    setFormKey((key) => key + 1)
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
      <LoadingFeedback message={sending ? "正在送出加班申請…" : undefined} />
      <DialogTrigger render={<Button />} className={previous ? buttons.basic : styles.new} data-tone="primary">
        <Icon size={previous ? 18 : 22} aria-hidden="true" /><span>{previous ? "修改後重新送出" : "新增申請"}</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${look.dialog} ${styles.dialog}`}>
        <div className={draft.dialogStack}>
          {sent ? <ResultView message={sent.message} /> : <>
            <DialogTitle className={draft.dialogTitle}>{previous ? "修改後重新送出" : "申請加班"}</DialogTitle>
            <DialogDescription className={draft.description}>
              {exempt ? "核准後以核准時段認列時數。" : "核准後依打卡認列時數。"}
            </DialogDescription>
            <RequestForm key={formKey} days={days} dates={dates} route={route} date={date} previous={previous} sending={sending} setSending={setSending}
              onSent={(caseId, message) => setSent({ caseId, message })} />
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** The latest answer for a time; key is the time and the returned case it was asked for. */
type Quoted = { key: string; quote?: OvertimeQuote; error?: string }

function RequestForm({ days, dates: offered, route, date, previous, sending, setSending, onSent }: {
  days: OvertimeDay[]
  dates: DateGroups
  route: OvertimeRoute | OvertimeFailure
  date?: string
  previous?: Previous
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, message: Message): void
}) {
  const identity = useRosterIdentity()
  const id = useId()
  const [initial] = useState<OvertimeForm>(() => previous
    ? { date: overtimeDate(previous.startsAt), start: taipeiClock(previous.startsAt), end: taipeiClock(previous.endsAt),
      compensation: previous.compensation, reason: previous.reason }
    : newOvertimeForm(days, date))
  const [values, setValues] = useState(initial)
  const [touched, setTouched] = useState<Partial<Record<keyof OvertimeForm, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const [quoted, setQuoted] = useState<Quoted>()
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const day = days.find((item) => item.date === values.date)
  // A day without a roster is offered for overtime that follows the shift of the day before.
  const before = day || !values.date ? undefined : days.find((item) => item.date === offsetDate(values.date!, -1))
  const note = offered.flatMap((group) => group.items).find((item) => item.value === values.date)?.note
  // A returned request keeps its day, which may no longer be among those a new one can take.
  const kept = previous && initial.date ? [{ value: initial.date, label: dayLabel(initial.date) }] : undefined
  const problems = overtimeProblems(values)
  const shown = (key: keyof OvertimeForm) => (attempted || touched[key]) ? problems[key] : undefined
  const dirty = JSON.stringify(values) !== JSON.stringify(initial)
  const times = values.date && isOvertimeTime(values.start) && isOvertimeTime(values.end)
    ? overtimeEnd(values.date, values.start, values.end) : undefined
  const startsAt = times?.startsAt ?? ""
  const endsAt = times?.endsAt ?? ""
  const previousCaseId = previous?.caseId
  const key = times ? `${startsAt}|${endsAt}` : ""
  // The figures of the last time stay, dimmed, until those of the new one arrive; only its own answer can stop it.
  const current = quoted?.key === key ? quoted : undefined
  const quote = times ? (current ?? quoted)?.quote : undefined
  const stop = current?.quote?.problem ?? undefined
  const late = times && Date.parse(`${startsAt}:00+08:00`) <= Date.now()

  // What the time comes to and whether it can be sent, worked out by the database once the choices settle.
  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const result = await postOvertime<OvertimeQuote>({
          action: "overtimeQuote", startsAt, endsAt, ...(previousCaseId && { previousCaseId }),
        }, identity, controller.signal)
        setQuoted("error" in result ? { key, error: result.error } : { key, quote: result })
      } catch {
        // A newer time replaced this one.
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, startsAt, endsAt, previousCaseId, identity])

  function change(next: Partial<OvertimeForm>, touch?: keyof OvertimeForm) {
    setValues((now) => ({ ...now, ...next }))
    if (touch) setTouched((now) => ({ ...now, [touch]: true }))
    setError("")
  }

  // A time still as the last day set it follows the shift and the punches of the new day.
  function chooseDate(next: string | null) {
    if (!next) return
    const set = values.date ? defaultOvertimeTimes(days, values.date) : { start: "", end: "" }
    const times = defaultOvertimeTimes(days, next)
    change({ date: next, ...(values.start === set.start && { start: times.start }), ...(values.end === set.end && { end: times.end }) }, "date")
  }

  function chooseTime(field: "start" | "end", value: string) {
    change({ [field]: value }, isOvertimeTime(value) ? field : undefined)
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      fields.current?.querySelector<HTMLElement>("[data-problem] :is(button, textarea, [data-slot='radio'])")?.focus()
    })
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending || stop) return
    setAttempted(true)
    setError("")
    if (Object.keys(problems).length || !values.compensation || !times) {
      focusFirstProblem()
      return
    }
    setSending(true)
    const result = await postOvertime<{ caseId: string }>({
      action: "overtimeSubmit", startsAt, endsAt, compensation: values.compensation, reason: trimCorrectionReason(values.reason),
      ...(previousCaseId && { previousCaseId }),
    }, identity)
    setSending(false)
    if ("error" in result || !result.caseId) {
      setError("error" in result ? result.error : unavailable)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const first = "error" in route ? undefined : route.steps.find((step) => step.action === "approve" && step.employee)
    onSent(result.caseId, {
      title: `已${previous ? "重新" : ""}送出加班申請`,
      facts: overtimeFacts({ startsAt: `${startsAt}:00+08:00`, endsAt: `${endsAt}:00+08:00`, compensation: values.compensation }),
      text: <NextStep signer={first?.employee} where="可在這一頁查看進度" />,
    })
  }

  return (
    <form className={draft.form} method="post" action="/api/overtime" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
        <Field name="date" invalid={shown("date") ? true : undefined} className={`${shared.field} ${styles.problem}`}
          data-problem={shown("date") ? "" : undefined}>
          <FieldLabel className={panel.label}>加班日期{star}</FieldLabel>
          <Choice label="加班日期" items={kept} groups={kept ? undefined : offered} value={values.date} className={styles.date}
            placeholder={kept || offered.length ? "請選擇日期" : "目前沒有已生效的班表"} onChange={chooseDate} />
          {day ? <p className={styles.shift}>{[overtimeShiftLabel(day), note].filter(Boolean).join(" · ")}</p>
            : before && <p className={styles.shift}>接 {dayLabel(before.date)}{overtimeShiftLabel(before)}</p>}
          <Problem text={shown("date")} />
        </Field>
        <div className={shared.field}>
          <div className={styles.times}>
            <TimeField name="start" label="開始時間" value={values.start} problem={shown("start")} onChange={(value) => chooseTime("start", value)} />
            <TimeField name="end" label="結束時間" value={values.end} problem={shown("end")} onChange={(value) => chooseTime("end", value)} />
          </div>
          {times && <p className={styles.sum}>
            共 <strong>{formatMinutes(Math.round((Date.parse(endsAt) - Date.parse(startsAt)) / 60_000))}</strong>
            {times.nextDay && <span className={look.badge} data-tone="notice">到次日 {values.end}</span>}
            {late && <span className={look.badge} data-tone="neutral">事後補申請</span>}
          </p>}
        </div>
        <div id={`${id}-stop`} className={look.status} role="status">
          {stop && <div className={styles.notice} data-tone="stop"><CircleAlert size={18} aria-hidden="true" /><p>{stop}</p></div>}
          {current?.error && <p className={look.warning}>{current.error}</p>}
        </div>
        <Field name="compensation" invalid={shown("compensation") ? true : undefined} className={shared.field}
          data-problem={shown("compensation") ? "" : undefined}>
          <FieldLabel className={panel.label}>換成{star}</FieldLabel>
          <RadioGroup className={`${shared.radioGroup} ${styles.choices}`} value={values.compensation} required
            data-problem={shown("compensation") ? "" : undefined}
            onValueChange={(next) => { if (next === "comp_leave" || next === "pay") change({ compensation: next }, "compensation") }}>
            {compensations.map((value) => <label className={shared.radioOption} key={value}>
              <Radio value={value}><RadioIndicator /></Radio><span className={shared.optionText}>{compensationLabels[value]}</span>
            </label>)}
          </RadioGroup>
          <Problem text={shown("compensation")} />
        </Field>
        <Field name="reason" invalid={shown("reason") ? true : undefined} className={shared.field}
          data-problem={shown("reason") ? "" : undefined}>
          <FieldLabel className={panel.label}>加班原因{star}</FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize required value={values.reason}
            placeholder={`例如協助急診支援、月底盤點，最多 ${overtimeReasonLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, reason: true }))}
            onChange={(event) => {
              const reason = event.target.value
              change({ reason }, trimCorrectionReason(reason) ? "reason" : undefined)
            }} />
          <Problem text={shown("reason")} />
        </Field>
        {quote?.usage ? <UsageMeters usage={quote.usage} stale={!current}>
          {quote.workDate && quote.workDate !== values.date && <p>這段加班計入 {dayLabel(quote.workDate)}的工時。</p>}
        </UsageMeters> : times && !current && <p className={wait.quoteWait}>
          <LoaderCircle className={wait.spin} size={16} aria-hidden="true" />正在計算工時…</p>}
        <div className={look.status} role="status">
          {current && !stop && <UsageNotice usage={current.quote?.usage ?? null}>仍可送出，主管簽核時也會看到這項提醒。</UsageNotice>}
        </div>
        <RoutePreview route={route} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="primary" disabled={sending || Boolean(stop)} focusableWhenDisabled
          aria-describedby={stop ? `${id}-stop` : undefined}>
          <Send size={18} aria-hidden="true" /><span>{previous ? "重新送出" : "送出申請"}</span>
        </Button>
      </div>
    </form>
  )
}

const star = <span className="required-mark" aria-hidden="true">*</span>

const Problem = ({ text }: { text?: string }) => text
  ? <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{text}</FieldError> : null

/** Hours 00–23 and minutes on the 5 minutes; picking an hour first sets the minutes to 00. */
function TimeField({ name, label, value, problem, onChange }: {
  name: "start" | "end"
  label: string
  value: string
  problem?: string
  onChange(value: string): void
}) {
  const id = useId()
  const [hour = "", minute = ""] = value.split(":")
  const issueId = problem ? `${id}-error` : undefined
  return (
    <div className={`${draft.timeGroup} ${styles.problem}`} role="group" aria-labelledby={`${id}-label`} data-problem={problem ? "" : undefined}>
      <span id={`${id}-label`} className={panel.label}>{label}{star}</span>
      <div className={draft.timeParts}>
        <TimePart label={`${label}，小時`} name={`${name}-hour`} placeholder="時" value={hour} options={hours} issueId={issueId}
          onChange={(next) => onChange(`${next}:${minute || "00"}`)} />
        <span aria-hidden="true">:</span>
        <TimePart label={`${label}，分鐘`} name={`${name}-minute`} placeholder="分" value={minute} options={minutes} issueId={issueId}
          onChange={(next) => onChange(`${hour}:${next}`)} />
      </div>
      {problem && <p id={issueId} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</p>}
    </div>
  )
}

/** The applicant's actions on a request: withdraw it before anyone acted, or change and send again, or cancel, after a return. */
export function OvertimeCaseActions({ detail, days, exempt, route }: {
  detail: OvertimeCase
  days: OvertimeDay[]
  exempt?: boolean
  route: OvertimeRoute | OvertimeFailure
}) {
  const router = useRouter()
  const [moving, startMove] = useTransition()
  const identity = useRosterIdentity()
  if (!detail.canWithdraw && !detail.canDrop) return null
  const { startsAt, endsAt, compensation, reason, workDate, shift } = detail.overtime
  const known = days.some((day) => day.date === workDate) || !shift ? days : [...days, { ...shift, date: workDate }]
  return (
    <div className={look.actions}>
      <LoadingFeedback message={moving ? "正在開啟加班申請…" : undefined} />
      {detail.canWithdraw && <WithdrawAction caseId={detail.caseId} facts={overtimeFacts(detail.overtime)} onDone={() => startMove(() => router.refresh())} />}
      {detail.canDrop && !detail.canResubmit && <OnlyDrop />}
      {detail.canResubmit && <OvertimeDialog days={known} exempt={exempt} route={route}
        previous={{ caseId: detail.caseId, startsAt, endsAt, compensation, reason }}
        onDone={(caseId) => startMove(() => router.push(`/overtime?case=${caseId}`))} />}
      {detail.canDrop && <DropAction noun="加班申請" endpoint="/api/overtime" facts={overtimeFacts(detail.overtime)}
        post={() => postOvertime<object>({ action: "overtimeWithdraw", caseId: detail.caseId, returned: true }, identity)}
        onDone={() => startMove(() => router.refresh())} />}
    </div>
  )
}

/** The time, how long and what for, as the dialogs about a request show it. */
const overtimeFacts = ({ startsAt, endsAt, compensation }: { startsAt: string; endsAt: string; compensation: Compensation }): Fact[] => [
  ["時間", overtimePeriod(startsAt, endsAt)],
  ["時數", formatMinutes(Math.round((Date.parse(endsAt) - Date.parse(startsAt)) / 60_000))],
  ["補償方式", compensationLabels[compensation]],
]

function WithdrawAction({ caseId, facts, onDone }: { caseId: string; facts: Fact[]; onDone(): void }) {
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
    const result = await postOvertime<object>({ action: "overtimeWithdraw", caseId }, identity)
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <ResultView message={{ tone: "back", title: "已取回加班申請",
    text: <>這段時間可以<strong>修改後重新申請</strong></> }} />
  else content = <>
    <ConfirmHead icon={Undo2} message={{ tone: "back", title: "確認取回加班申請", facts,
      text: <p>取回後<strong>不再簽核</strong>，這段時間可以重新申請。</p> }} />
    <form className={draft.form} method="post" action="/api/overtime" onSubmit={send} aria-busy={sending}>
      <div className={draft.fields}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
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
      <LoadingFeedback message={sending ? "正在取回加班申請…" : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Undo2 size={18} aria-hidden="true" /><span>取回</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => safe.current}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}
