"use client"

import { useRef, useState, useTransition, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { CalendarMinus, CalendarX2, CircleAlert, FilePen, LoaderCircle, Send, X } from "lucide-react"
import { dayLabel } from "../lib/attendance"
import {
  cancelGaps, cancelPeriods, cancelSince, cancelWays, lastDayProblem, stayingShifts, type CancelBody, type CancelCase, type CancelQuote,
  type CancelTarget,
} from "../lib/leave-cancellation"
import {
  formatLeaveDuration, formatLeaveHours, leaveAmountLabel, leavePeriodLabel, leaveShiftLabel, leaveTextLimit, leaveTypeLabels, longLeaveDates, trimLeaveText,
  type LeaveCase, type LeaveFailure, type LeaveRoute, type LeaveShift,
} from "../lib/leave-request"
import { confirmationSummary, withConfirmSteps } from "../lib/shift-swap"
import { useRosterIdentity } from "./admin-identity-controls"
import { Choice, LongDay, QuoteShift, WithdrawAction } from "./leave-requests"
import { DropAction, OnlyDrop } from "./drop-request"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { NextStep, ResultView, type Fact, type Message } from "./message"
import { RoutePreview } from "./punch-corrections"
import { leaveUnavailable, postLeave, RosterChanges, SwapDecision, useLeaveRead } from "./shift-swaps"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-requests.module.css"

type Way = "full" | "early"
/** A returned 銷假 to change: the last day that was to stay, or none when all of it was given back. */
type Previous = { caseId: string; lastDate: string | null; reason: string | null }

const ways = [
  { value: "full", label: "全部銷假", Icon: CalendarX2 },
  { value: "early", label: "提前結束", Icon: CalendarMinus },
] as const
const inForce = "簽核完成前，請假照常有效。"

/** The day a returned 銷假 left as the last one: the day of 長假, or the date of the shift that ended then. */
function keptDate({ byDay, startsAt, endsAt, beforeShifts }: CancelBody) {
  if (!endsAt) return null
  if (byDay) return longLeaveDates({ startsAt, endsAt }).last
  return beforeShifts.find((shift) => Date.parse(shift.end) === Date.parse(endsAt))?.date ?? null
}

/**
 * 申請銷假 on an approved leave, and what can be done with a 銷假 case: the applicant withdraws it before a manager acted
 * or changes and sends it again or cancels it after a return; a 代班人 agrees to have their day put back, or declines.
 */
export function CancelActions({ detail, route, today }: {
  detail: LeaveCase | CancelCase
  route: LeaveRoute | LeaveFailure
  today: string
}) {
  const router = useRouter()
  const [moving, startMove] = useTransition()
  const [notice, setNotice] = useState("")
  const identity = useRosterIdentity()
  const { caseId } = detail
  const refresh = () => startMove(() => router.refresh())
  const facts: Fact[] = detail.type === "leave" ? [] : [["假別", detail.cancel.type && leaveTypeLabels[detail.cancel.type]],
    ["原請假", cancelPeriods(detail.cancel).before], ["改為", cancelPeriods(detail.cancel).after]]
  const show = (id: string) => startMove(() => router.push(`/leave?case=${id}`))
  let dialog
  if (detail.type === "leave") {
    const { type, byDay, startsAt, endsAt, shifts } = detail.leave
    if (detail.canCancel) {
      dialog = <CancelDialog target={{ caseId, type, byDay, startsAt, endsAt, shifts }} route={route} today={today} onDone={show} />
    }
  } else if (detail.canResubmit) {
    const { leaveCaseId, type, byDay, startsAt, beforeEndsAt, beforeShifts, reason } = detail.cancel
    dialog = <CancelDialog target={{ caseId: leaveCaseId, type, byDay, startsAt, endsAt: beforeEndsAt, shifts: beforeShifts }}
      previous={{ caseId, lastDate: keptDate(detail.cancel), reason }} route={route} today={today} onDone={show} />
  }
  return (
    <div className={look.actions}>
      <LoadingFeedback message={moving ? "正在開啟銷假申請…" : undefined} />
      <div className={styles.status} role="status">{notice && <Notice tone="done" text={notice} />}</div>
      {detail.type === "leave_cancel" && detail.canDrop && !detail.canResubmit && <OnlyDrop />}
      {dialog}
      {detail.type === "leave_cancel" && detail.canWithdraw && <WithdrawAction caseId={caseId} kind="cancel" facts={facts} onDone={refresh} />}
      {detail.type === "leave_cancel" && detail.canDrop && <DropAction noun="銷假申請" endpoint="/api/leave" facts={facts} kept="原請假照常有效"
        onDone={refresh} post={() => postLeave<object>({ action: "leaveWithdraw", caseId, returned: true }, identity)} />}
      {detail.type === "leave_cancel" && detail.canConfirm && <SwapDecision caseId={caseId} kind="cancel"
        subject={confirmationSummary({ kind: "cancel", applicant: detail.applicant })} onDone={setNotice} />}
    </div>
  )
}

function CancelDialog({ target, route, today, previous, onDone }: {
  target: CancelTarget
  route: LeaveRoute | LeaveFailure
  today: string
  previous?: Previous
  onDone(caseId: string): void
}) {
  const possible = cancelWays(target, today, previous && cancelSince({ ...target, ...previous }))
  const first: Way = possible.early && (!possible.full || previous?.lastDate) ? "early" : "full"
  const [open, setOpen] = useState(false)
  const [way, setWay] = useState(first)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ caseId: string; message: Message }>()
  const [formKey, setFormKey] = useState(0)
  const Icon = previous ? FilePen : CalendarX2
  const title = previous ? "修改後重新送出" : "申請銷假"

  function close() {
    setOpen(false)
    setFormKey((key) => key + 1)
    setWay(first)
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
      <LoadingFeedback message={sending ? "正在送出銷假申請…" : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone={previous ? "primary" : "neutral"}>
        <Icon size={18} aria-hidden="true" /><span>{title}</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${look.dialog}`}>
        <div className={`${draft.dialogStack} ${styles.applicationStack}`}>
          {sent ? <ResultView message={sent.message} /> : <>
            <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
            <DialogDescription className={draft.description}>{way === "full" ? "取消整件請假，恢復原本的班表。"
              : possible.full ? "請到選定的日子為止，之後恢復原本的班表。" : "請假已開始超過 7 天，只能提前結束。"}{inForce}</DialogDescription>
            <CancelForm key={formKey} open={open} target={target} route={route} today={today} previous={previous} way={way} first={first}
              setWay={possible.full && possible.early ? setWay : undefined} sending={sending} setSending={setSending}
              onSent={(caseId, message) => setSent({ caseId, message })} />
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function CancelForm({ open, target, route, today, previous, way, first, setWay, sending, setSending, onSent }: {
  /** A closing dialog reads nothing more: what it sent is already waiting for a decision. */
  open: boolean
  target: CancelTarget
  route: LeaveRoute | LeaveFailure
  today: string
  previous?: Previous
  way: Way
  /** The way the form opened with. */
  first: Way
  /** Missing when only one way is possible. */
  setWay?(way: Way): void
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, message: Message): void
}) {
  const identity = useRosterIdentity()
  const { byDay } = target
  // One sent again can go back to the day it began with.
  const since = previous && cancelSince({ ...target, ...previous })
  const choices = byDay ? [] : stayingShifts(target.shifts, today, since)
  const initial = {
    lastDate: byDay || choices.some((shift) => shift.date === previous?.lastDate) ? previous?.lastDate ?? null : null,
    reason: previous?.reason ?? "",
  }
  const [lastDate, setLastDate] = useState(initial.lastDate)
  const [reason, setReason] = useState(initial.reason)
  const [touched, setTouched] = useState<{ lastDate?: boolean; reason?: boolean }>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const early = way === "early"
  const dateProblem = !early ? undefined : byDay ? lastDayProblem(lastDate, target, today, since) : lastDate ? undefined : "請選擇最後請假的班次。"
  const reasonProblem = Array.from(trimLeaveText(reason)).length > leaveTextLimit ? `銷假說明最多 ${leaveTextLimit} 字。` : undefined
  const shownDate = attempted || touched.lastDate ? dateProblem : undefined
  const shownReason = attempted || touched.reason ? reasonProblem : undefined
  const request = { cancelCaseId: target.caseId, ...(early && lastDate && { lastDate }),
    ...(previous && { previousCaseId: previous.caseId }) }
  const { data: quote, error: quoteError, loading } = useLeaveRead<CancelQuote>(!open || dateProblem ? null : { action: "leaveQuote", ...request })
  const dirty = way !== first || lastDate !== initial.lastDate || reason !== initial.reason
  const people = quote?.people ?? []

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setAttempted(true)
    setError("")
    if (dateProblem || reasonProblem) {
      requestAnimationFrame(() => fields.current?.querySelector<HTMLElement>(
        "[data-problem] button, [data-problem] textarea, [data-problem] input[data-slot='date-input-segment']")?.focus())
      return
    }
    const issue = quote?.problem ?? quoteError ?? (loading ? "正在計算恢復的班次，請稍候再送出。" : undefined)
    if (issue) {
      setError(issue)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const note = trimLeaveText(reason)
    setSending(true)
    const result = await postLeave<{ caseId: string }>({ action: "leaveSubmit", ...request, ...(note && { reason: note }) }, identity)
    setSending(false)
    if ("error" in result || !result.caseId) {
      setError("error" in result ? result.error : leaveUnavailable)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const manager = "error" in route ? undefined : route.steps.find((step) => step.action === "approve" && step.employee)
    onSent(result.caseId, {
      title: `已${previous ? "重新" : ""}送出銷假申請`,
      facts: [["假別", target.type && leaveTypeLabels[target.type]], ["原請假", leavePeriodLabel({ ...target, days: null })],
        early ? ["請到", lastDate && dayLabel(lastDate)] : ["銷假", "全部銷假"]],
      text: <NextStep waitFor={people.map((person) => person.name)} signer={manager?.employee} />,
    })
  }

  return (
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
        {setWay && <RadioGroup className={`${shared.radioGroup} ${styles.modes}`} aria-label="銷假方式" value={way}
          onValueChange={(next) => {
            if (next !== "full" && next !== "early") return
            setWay(next)
            setAttempted(false)
            setError("")
          }}>
          {ways.map(({ value, label, Icon }) => <label className={shared.radioOption} key={value}>
            <Radio value={value} aria-label={label}><RadioIndicator /></Radio>
            <Icon size={18} aria-hidden="true" /><span>{label}</span>
          </label>)}
        </RadioGroup>}
        {early && (byDay
          ? <LongDay name="lastDate" label="最後請假日" value={lastDate} problem={shownDate}
              onTouch={() => setTouched((now) => ({ ...now, lastDate: true }))}
              onChange={(value) => {
                setLastDate(value)
                setError("")
              }} />
          : <LastShift shifts={choices} value={lastDate} problem={shownDate} onChange={(value) => {
              setLastDate(value)
              setError("")
            }} />)}
        {!dateProblem && <BackPanel quote={quote} error={quoteError} loading={loading} />}
        {quote && quote.changes.length > 0 && <div className={styles.quote}>
          <strong className={panel.label}>代班人恢復的班表</strong>
          <RosterChanges changes={quote.changes} />
        </div>}
        <Field name="reason" invalid={shownReason ? true : undefined} className={shared.field} data-problem={shownReason ? "" : undefined}>
          <FieldLabel className={panel.label}>銷假說明</FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize value={reason}
            placeholder={`例如行程取消、提前返回上班，最多 ${leaveTextLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, reason: true }))}
            onChange={(event) => {
              setReason(event.target.value)
              setError("")
            }} />
          {shownReason && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shownReason}</FieldError>}
        </Field>
        <RoutePreview route={people.length && !("error" in route) ? withConfirmSteps(route, people) : route} />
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
  )
}

function LastShift({ shifts, value, problem, onChange }: {
  shifts: LeaveShift[]
  value: string | null
  problem?: string
  onChange(value: string | null): void
}) {
  return (
    <Field name="lastDate" invalid={problem ? true : undefined} className={shared.field} data-problem={problem ? "" : undefined}>
      <FieldLabel className={panel.label}>最後請假的班次<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
      <Choice label="最後請假的班次" className={styles.shiftChoice} value={value} placeholder="請選擇班次" onChange={onChange}
        items={shifts.map((shift) => ({ value: shift.date, label: leaveShiftLabel(shift) }))} />
      {problem && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</FieldError>}
    </Field>
  )
}

/** The days or hours given back and the shifts worked again; only the total and the problem are announced. */
function BackPanel({ quote, error, loading }: { quote?: CancelQuote; error?: string; loading: boolean }) {
  const gaps = quote && cancelGaps(quote)
  return (
    <div className={styles.quote}>
      <strong className={panel.label}>恢復的班次</strong>
      <div role="status">
        {loading && <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在計算恢復的班次…</p>}
        {error && <p className={look.warning}>{error}</p>}
        {quote && <p className={styles.quoteTotal}>共 <strong>{leaveAmountLabel({ byDay: quote.days !== null, ...quote })}</strong></p>}
        {quote && quote.days !== null && quote.minutes > 0 && <p>已排班次 {formatLeaveHours(quote.minutes)}</p>}
        {gaps && <p>{gaps}</p>}
        {quote?.problem && <p className={look.warning}>{quote.problem}</p>}
      </div>
      {quote && quote.shifts.length > 0 && <ul className={styles.quoteShifts}>
        {quote.shifts.map((shift) => <QuoteShift key={shift.date} shift={shift} />)}</ul>}
    </div>
  )
}

/**
 * What a 銷假 asks for: the leave before and after, what is given back, the 代班人's days put back and why. A 代班人 sees
 * 請假 for the type and only their own days; the applicant can open the leave.
 */
export function CancelContent({ cancel, applicant, linked }: { cancel: CancelBody; applicant?: CancelCase["applicant"]; linked?: boolean }) {
  const { annual, comp, byDay, changes, problem } = cancel
  const { before, after } = cancelPeriods(cancel)
  const gaps = cancelGaps(cancel)
  const type = cancel.type ? leaveTypeLabels[cancel.type] : "請假"
  return <>
    {problem && <p className={look.warning}>{problem}</p>}
    <dl className={look.facts}>
      {applicant && <div><dt>申請人</dt><dd>{[applicant.name, applicant.unit].filter(Boolean).join("・")}</dd></div>}
      <div><dt>假別</dt><dd>{type}</dd></div>
      <div><dt>原請假</dt><dd>{linked ? <PortalLink href={`/leave?case=${cancel.leaveCaseId}`}>{before}</PortalLink> : before}</dd></div>
      <div><dt>銷假後</dt><dd><strong>{after}</strong></dd></div>
      <div><dt>{byDay ? "取消天數" : "取消時數"}</dt><dd>共 {leaveAmountLabel(cancel)}</dd></div>
      {cancel.type && <div><dt>恢復的班次</dt><dd>
        {cancel.shifts.length ? <ul className={styles.quoteShifts}>{cancel.shifts.map((shift) => <QuoteShift key={shift.date} shift={shift} />)}</ul>
          : !gaps && "沒有"}
        {gaps && <p className={styles.gaps}>{gaps}</p>}</dd></div>}
      {changes.length > 0 && <div><dt>代班人恢復的班表</dt><dd><RosterChanges changes={changes} /></dd></div>}
      {annual && annual.balanceMinutes !== null && <div><dt>特休</dt><dd>餘額 {formatLeaveHours(annual.balanceMinutes)}
        {annual.afterMinutes !== null && `，核准後 ${formatLeaveHours(annual.afterMinutes)}`}</dd></div>}
      {comp && <div><dt>補休</dt><dd>餘額 {formatLeaveDuration(comp.balanceMinutes)}
        {comp.afterMinutes !== null && `，核准後 ${formatLeaveDuration(comp.afterMinutes)}`}</dd></div>}
      {cancel.reason && <div><dt>銷假說明</dt><dd>{cancel.reason}</dd></div>}
    </dl>
  </>
}
