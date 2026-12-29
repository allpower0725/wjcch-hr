"use client"

import { useEffect, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import {
  Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxItemIndicator, ComboboxList, ComboboxTrigger,
} from "@ui-sdk/react/combobox"
import { Dialog, DialogClose, DialogContent, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { ArrowLeftRight, ArrowRight, Ban, CalendarX2, Check, ChevronDown, CircleAlert, LoaderCircle, Send, UserRoundCheck, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { dayLabel } from "../lib/attendance"
import { trimLeaveText, type LeaveFailure, type LeavePost, type LeaveRoute, type MyLeaves } from "../lib/leave-request"
import {
  confirmationLabels, confirmationSummary, dayLabelText, declineProblem, declineTextLimit, ownDayLabel, swapProblems, swapTextLimit, withConfirmSteps,
  type RosterChange, type SwapCase, type SwapChoice, type SwapConfirmation, type SwapDates, type SwapPerson, type SwapProblems, type SwapQuote,
} from "../lib/shift-swap"
import { useRosterIdentity } from "./admin-identity-controls"
import { AttentionItem } from "./attention-items"
import { ConfirmHead, NextStep, ResultView, type Message, type Move } from "./message"
import { LoadingFeedback } from "./loading-state"
import { RoutePreview } from "./punch-corrections"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import identityStyles from "./admin-identity.module.css"
import shared from "./line-binding-admin.module.css"
import action from "./roster-approval.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-requests.module.css"

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
export const leaveUnavailable = "無法確認申請是否已處理，請重新載入查看後再試。"

/** Sends a request of the 請假/調班 page to /api/leave; the error is the database's message, or that the result is unknown. */
export async function postLeave<T>(body: LeavePost, identity: string, signal?: AbortSignal): Promise<T | { error: string }> {
  try {
    const response = await fetch("/api/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", [rosterIdentityHeader]: identity },
      body: JSON.stringify(body),
      signal,
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) return { error: result?.error || leaveUnavailable }
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    return { error: leaveUnavailable }
  }
}

/** A read the forms need, sent again whenever what it asks for changes; nothing is sent while body is null. */
export function useLeaveRead<T extends object>(body: LeavePost | null) {
  const identity = useRosterIdentity()
  const key = body ? JSON.stringify(body) : ""
  const [loaded, setLoaded] = useState<{ key: string; data?: T; error?: string }>()
  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    postLeave<T>(JSON.parse(key) as LeavePost, identity, controller.signal).then(
      (result) => setLoaded("error" in result ? { key, error: result.error } : { key, data: result }),
      // A newer request replaced this one.
      () => undefined,
    )
    return () => controller.abort()
  }, [key, identity])
  const current = key && loaded?.key === key ? loaded : undefined
  return { data: current?.data, error: current?.error, loading: Boolean(key) && !current }
}

const personLabel = (person: SwapPerson) => [person.name, person.unit].filter(Boolean).join("・")

/** The combobox value of a choice: nobody, or the colleague's number. */
const choiceId = (choice: SwapChoice | null) => choice === null ? null : choice === "own" ? choice : String(choice.employeeId)

/**
 * Who to swap with: nobody, which moves the shift to a day off of the applicant's own, or a colleague searched by name among
 * those of the applicant's unit the database offers for the date.
 */
function PersonPicker({ date, people, loading, error, value, onChange, invalid }: {
  date: string | null
  people?: SwapPerson[]
  loading: boolean
  error?: string
  value: SwapChoice | null
  onChange(choice: SwapChoice | null): void
  invalid?: string
}) {
  const label = value === "own" ? ownDayLabel : value?.name ?? ""
  const [query, setQuery] = useState(label)
  const [labelShown, setLabelShown] = useState(label)
  if (label !== labelShown) {
    setLabelShown(label)
    setQuery(label)
  }

  let placeholder = "輸入同仁姓名"
  if (!date) placeholder = "請先選擇調班日期"
  else if (loading) placeholder = "正在載入同仁…"
  return (
    <Field name="target" invalid={invalid ? true : undefined} className={shared.field} data-problem={invalid ? "" : undefined}>
      <FieldLabel className={panel.label}>調班對象<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
      <Combobox value={choiceId(value)} query={query} onQueryChange={setQuery} required
        disabled={!people} presentation="auto" itemToLabel={(id: string) => {
          if (id === "own") return ownDayLabel
          return people?.find((entry) => String(entry.employeeId) === id)?.name ?? (choiceId(value) === id ? label : "")
        }}
        onValueChange={(id) => onChange(id === "own" ? id : people?.find((entry) => String(entry.employeeId) === id) ?? null)}>
        <div className={identityStyles.inputRow}>
          <ComboboxInput className={`${action.input} ${styles.person}`} placeholder={placeholder} />
          <ComboboxTrigger render={<Button />} type="button" className={action.action} aria-label="顯示可調班的同仁">
            <ChevronDown size={18} aria-hidden="true" />
          </ComboboxTrigger>
        </div>
        <ComboboxContent className={`${panel.options} ${identityStyles.results}`} sideOffset={6} collisionPadding={12}>
          <ComboboxEmpty className={identityStyles.empty}>沒有符合的同仁。</ComboboxEmpty>
          <ComboboxList>
            <ComboboxItem className={panel.option} value="own" label={ownDayLabel}>
              <span className={panel.value}>{ownDayLabel}</span>
              <ComboboxItemIndicator className={panel.indicator}><Check size={15} aria-hidden="true" /></ComboboxItemIndicator>
            </ComboboxItem>
            {(people ?? []).map((person) => (
              <ComboboxItem className={panel.option} key={person.employeeId} value={String(person.employeeId)}
                label={person.name}>
                <span className={panel.value}>{person.name}</span>
                <ComboboxItemIndicator className={panel.indicator}><Check size={15} aria-hidden="true" /></ComboboxItemIndicator>
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {error && <p className={look.warning}>{error}</p>}
      {invalid && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{invalid}</FieldError>}
    </Field>
  )
}

/** Each day a 調班 or 代班 changes: whose day, the date, and the day before and after. */
export function RosterChanges({ changes }: { changes: RosterChange[] }) {
  if (!changes.length) return null
  return (
    <ul className={styles.changes}>
      {changes.map((change) => (
        <li key={`${change.employeeId}-${change.date}`}>
          <strong>{change.employee}</strong> {dayLabel(change.date)}：
          <span>{dayLabelText(change.before, change.date)}</span>
          <ArrowRight className={styles.changeArrow} size={16} aria-hidden="true" /><span className="sr-only">改為</span>
          <strong>{dayLabelText(change.after, change.date)}</strong>
        </li>
      ))}
    </ul>
  )
}

/** What a 調班 asks for, as its case shows it; the applicant is listed where the viewer may not be them, the staffing for managers. */
export function SwapContent({ swap, applicant, staffing }: {
  swap: SwapCase["swap"]
  applicant?: SwapCase["applicant"]
  staffing?: SwapCase["staffing"]
}) {
  return (
    <dl className={look.facts}>
      {applicant && <div><dt>申請人</dt><dd>{personLabel({ employeeId: applicant.employeeId, name: applicant.name, unit: applicant.unit })}</dd></div>}
      <div><dt>調班日期</dt><dd>{dayLabel(swap.date)}</dd></div>
      {swap.target && <div><dt>調班對象</dt><dd>{personLabel(swap.target)}</dd></div>}
      <div><dt>{swap.target ? "對象日期" : "改到"}</dt><dd>{dayLabel(swap.targetDate)}</dd></div>
      <div><dt>班表變更</dt><dd>{swap.changes.length ? <RosterChanges changes={swap.changes} /> : "沒有"}</dd></div>
      {staffing && <div><dt>上班人數</dt><dd><ul className={styles.changes}>
        {staffing.map(({ date, before, after }) => <li key={date}>
          {dayLabel(date)} <span>{before}</span>
          <ArrowRight className={styles.changeArrow} size={16} aria-hidden="true" /><span className="sr-only">改為</span>
          <strong>{after} 人</strong>
        </li>)}
      </ul></dd></div>}
      {swap.reason && <div><dt>調班說明</dt><dd>{swap.reason}</dd></div>}
    </dl>
  )
}

export type SwapPrevious = { caseId: string; date: string; target: SwapPerson | null; targetDate: string; reason: string | null
  /** The colleague did not agree, so another one has to be chosen. */
  declined?: boolean }
type Touchable = keyof SwapProblems

/** The 調班 form: my work day, the colleague and their day or a day off of my own, the changes the swap makes and the route it takes. */
export function SwapForm({ today, workDays, route, prefillDate, onOwnDay, previous, sending, setSending, onSent }: {
  today: string
  workDays: MyLeaves["workDays"]
  route: LeaveRoute | LeaveFailure
  /** The day 打卡紀錄 opened the page for, used when it is one of the work days. */
  prefillDate?: string
  /** Told whether the shift moves to a day off of the applicant's own, which the dialog says it does. */
  onOwnDay(own: boolean): void
  previous?: SwapPrevious
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, message: Message): void
}) {
  const identity = useRosterIdentity()
  const [initial] = useState<{ date: string | null; target: SwapChoice | null; targetDate: string | null; reason: string }>(() => ({
    // A day no longer worked, or begun since, has to be chosen anew.
    date: workDays.find((entry) => entry.date === (previous?.date ?? prefillDate))?.date ?? null,
    target: previous && !previous.declined ? previous.target ?? "own" : null,
    targetDate: previous && !previous.declined ? previous.targetDate : null,
    reason: previous?.reason ?? "",
  }))
  const [date, setDate] = useState<string | null>(initial.date)
  const [chosen, setChosen] = useState<SwapChoice | null>(initial.target)
  const [targetDate, setTargetDate] = useState<string | null>(initial.targetDate)
  const [reason, setReason] = useState(initial.reason)
  const [touched, setTouched] = useState<Partial<Record<Touchable, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const people = useLeaveRead<{ people: SwapPerson[] }>(date ? { action: "swapPeople", date } : null)
  const list = people.data?.people
  // Someone who cannot take the new date is no longer a choice; with nobody to swap with, the only one is a day off of one's own.
  const listed = chosen === null || chosen === "own" || !list || list.some((person) => person.employeeId === chosen.employeeId)
  const target = (listed ? chosen : null) ?? (list?.length === 0 ? "own" : null)
  const own = target === "own"
  const withPerson = target && target !== "own" ? { targetId: target.employeeId } : {}
  useEffect(() => onOwnDay(own), [own, onOwnDay])

  const dates = useLeaveRead<SwapDates>(date && target ? { action: "swapDates", date, ...withPerson } : null)
  const offered = dates.data?.dates
  // A day no longer offered for the chosen date and person is not a choice.
  const pairDate = targetDate && offered?.some((entry) => entry.date === targetDate) ? targetDate : null
  const quote = useLeaveRead<SwapQuote>(date && target && pairDate
    ? { action: "swapQuote", date, ...withPerson, targetDate: pairDate } : null)
  const problems = swapProblems({ date, targetId: own ? "own" : withPerson.targetId ?? null, targetDate: pairDate, reason }, today)
  const shown = (field: Touchable) => (attempted || touched[field]) ? problems[field] : undefined
  const blocked = quote.data?.problem ?? undefined
  const dirty = date !== initial.date || choiceId(chosen) !== choiceId(initial.target) || targetDate !== initial.targetDate
    || reason !== initial.reason
  const mine = workDays.map((entry) => ({ value: entry.date, label: `${dayLabel(entry.date)} ${dayLabelText(entry.day, entry.date)}` }))
  const theirs = (offered ?? []).map((entry) => ({
    value: entry.date,
    label: `${dayLabel(entry.date)} ${dayLabelText(entry.day, entry.date)}${entry.date === date ? "（同日互換）" : ""}`,
  }))
  let theirsPlaceholder = own ? "請選擇自己的休假日" : "請選擇對象的日期"
  if (!date || !target) theirsPlaceholder = "請先選擇調班日期與對象"
  else if (dates.loading) theirsPlaceholder = own ? "正在查詢休假日…" : "正在查詢對象的班表…"
  else if (offered && offered.length === 0) {
    theirsPlaceholder = target === "own" ? "已生效班表上沒有可改的休假日"
      : dates.data?.sameShift ? `${target.name}當天和你同班別，不需調班` : `${target.name} 沒有可以交換的日子`
  }
  const quoteTitle = own ? "調整後的班表" : "交換後的班表"

  function touch(field: Touchable) {
    setTouched((now) => ({ ...now, [field]: true }))
    setError("")
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      fields.current?.querySelector<HTMLElement>("[data-problem] input:not([type='hidden']), [data-problem] textarea, [data-problem] button")
        ?.focus()
    })
  }

  function showError(text: string) {
    setError(text)
    requestAnimationFrame(() => formError.current?.focus())
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setAttempted(true)
    setError("")
    if (Object.keys(problems).length || !date || !target || !pairDate) {
      focusFirstProblem()
      return
    }
    if (!quote.data) return showError(quote.error ?? `正在確認${quoteTitle}，請稍候再送出。`)
    if (quote.data.problem) return showError(quote.data.problem)
    const note = trimLeaveText(reason)
    setSending(true)
    const result = await postLeave<{ caseId: string }>({
      action: "swapSubmit", date, ...withPerson, targetDate: pairDate,
      ...(note && { reason: note }), ...(previous && { previousCaseId: previous.caseId }),
    }, identity)
    setSending(false)
    if ("error" in result || !result.caseId) return showError("error" in result ? result.error : leaveUnavailable)
    const colleague = target === "own" ? null : target
    onSent(result.caseId, {
      title: `已${previous ? "重新" : ""}送出調班申請`,
      move: swapMove({ date, targetDate: pairDate, target: colleague }),
      text: <NextStep waitFor={colleague ? [colleague.name] : undefined} signer="主管" />,
    })
  }

  return (
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
        <DaySelect name="date" label="調班日期" items={mine} value={date} problem={shown("date")}
          placeholder={mine.length ? "請選擇自己上班的日子" : "近期沒有上班的班次"}
          onChange={(next) => {
            setDate(next)
            touch("date")
          }} />
        <PersonPicker date={date} people={list} loading={people.loading} error={people.error} value={target} invalid={shown("target")}
          onChange={(choice) => {
            setChosen(choice)
            // The same date means another thing once the shift no longer goes to a colleague, or does again.
            if ((choice === "own") !== own) {
              setTargetDate(null)
              setTouched((now) => ({ ...now, targetDate: false }))
            }
            if (choice) touch("target")
          }} />
        <DaySelect name="targetDate" label={own ? "改到哪一天" : "對象日期"} items={theirs} value={pairDate} problem={shown("targetDate")}
          placeholder={theirsPlaceholder} onChange={(next) => {
            setTargetDate(next)
            touch("targetDate")
          }} />
        {dates.error && <p className={look.warning}>{dates.error}</p>}
        {pairDate && <div className={styles.quote} role="status" aria-live="polite">
          <strong className={panel.label}>{quoteTitle}</strong>
          {quote.loading && <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在確認{quoteTitle}…</p>}
          {quote.error && <p className={look.warning}>{quote.error}</p>}
          {quote.data && <RosterChanges changes={quote.data.changes} />}
          {blocked && <p className={look.warning}>{blocked}</p>}
        </div>}
        <Field name="reason" invalid={shown("reason") ? true : undefined} className={shared.field}
          data-problem={shown("reason") ? "" : undefined}>
          <FieldLabel className={panel.label}>調班說明</FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize value={reason}
            placeholder={`例如家中有事，最多 ${swapTextLimit} 字`} enterKeyHint="enter" onBlur={() => touch("reason")}
            onChange={(event) => {
              setReason(event.target.value)
              setError("")
            }} />
          {shown("reason") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("reason")}</FieldError>}
        </Field>
        <RoutePreview route={target && target !== "own" && !("error" in route) ? withConfirmSteps(route, [target]) : route} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="primary" disabled={sending || Boolean(blocked)} focusableWhenDisabled>
          <Send size={18} aria-hidden="true" /><span>{previous ? "重新送出" : "送出申請"}</span>
        </Button>
      </div>
    </form>
  )
}

/** A required pick among dates, each read with its shift. */
function DaySelect({ name, label, items, value, problem, placeholder, onChange }: {
  name: string
  label: string
  items: { value: string; label: string }[]
  value: string | null
  problem?: string
  placeholder: string
  onChange(value: string | null): void
}) {
  return (
    <Field name={name} invalid={problem ? true : undefined} className={shared.field} data-problem={problem ? "" : undefined}>
      <FieldLabel className={panel.label}>{label}<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
      <Select items={items} value={value} placeholder={placeholder} required presentation="auto" disabled={items.length === 0}
        onValueChange={(next) => onChange(typeof next === "string" ? next : null)}>
        <SelectTrigger className={`${panel.trigger} ${styles.type}`}>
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
      {problem && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</FieldError>}
    </Field>
  )
}

const confirmationIcons = { swap: ArrowLeftRight, substitute: UserRoundCheck, cancel: CalendarX2 }
const agreedTexts: Record<SwapConfirmation["kind"], string> = {
  swap: "已同意調班。接著由主管簽核。",
  substitute: "已同意代班。所有代班人都同意後由主管簽核。",
  cancel: "已同意銷假。所有代班人都同意後由主管簽核。",
}

/** What a colleague asks this employee to agree to, a 調班, a 代班 or a 銷假, as one of the page's 待處理事項. */
export function ConfirmationItem({ item, onDone }: { item: SwapConfirmation; onDone(text: string): void }) {
  const subject = confirmationSummary(item)
  return (
    <AttentionItem icon={confirmationIcons[item.kind]} title={subject}
      badges={[{ label: "待我確認", tone: "notice" }, { label: confirmationLabels[item.kind], tone: "neutral" }]}
      meta={<>{item.applicant.unit} · 送出 <time dateTime={item.submittedAt}>{timestamp.format(new Date(item.submittedAt))}</time></>}>
      <RosterChanges changes={item.changes} />
      {item.reason && <p className={look.itemMeta}>調班說明：{item.reason}</p>}
      <SwapDecision caseId={item.caseId} kind={item.kind} subject={subject} onDone={onDone} />
    </AttentionItem>
  )
}

/** The two days of a 調班: with the colleague's name, or to a day off of the applicant's own. */
export const swapMove = ({ date, targetDate, target }: { date: string; targetDate: string; target: { name: string } | null }): Move => ({
  from: ["原上班日", dayLabel(date)], to: [target ? `與${target.name}對調` : "改到", dayLabel(targetDate)], swapped: Boolean(target),
})

/** 同意 sends at once; 不同意 asks for the reason first. onDone gets what to tell the employee once the page refreshes. */
export function SwapDecision({ caseId, kind, subject, onDone }: {
  caseId: string
  kind: SwapConfirmation["kind"]
  subject: string
  onDone(text: string): void
}) {
  const identity = useRosterIdentity()
  const router = useRouter()
  const [refreshing, startRefresh] = useTransition()
  const [agreeing, setAgreeing] = useState(false)
  const [error, setError] = useState("")
  const busy = agreeing || refreshing

  function finish(text: string) {
    onDone(text)
    startRefresh(() => router.refresh())
  }

  async function agree() {
    if (busy) return
    setAgreeing(true)
    setError("")
    const result = await postLeave<object>({ action: "swapConfirm", caseId }, identity)
    setAgreeing(false)
    if ("error" in result) setError(result.error)
    else finish(agreedTexts[kind])
  }

  return (
    <div className={look.actions}>
      <LoadingFeedback message={agreeing ? "正在送出同意…" : refreshing ? "正在更新待確認的申請…" : undefined} />
      <Button className={buttons.basic} data-tone="primary" onClick={agree} disabled={busy} focusableWhenDisabled
        aria-label={`同意，${subject}`}>
        <Check size={18} aria-hidden="true" /><span>同意</span>
      </Button>
      <DeclineAction caseId={caseId} subject={subject} disabled={busy}
        onDone={() => finish("已回覆不同意。這件申請已退回申請人。")} />
      {error && <Notice tone="error" role="alert" text={error} />}
    </div>
  )
}

function DeclineAction({ caseId, subject, disabled, onDone }: { caseId: string; subject: string; disabled: boolean; onDone(): void }) {
  const identity = useRosterIdentity()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [touched, setTouched] = useState(false)
  const [attempted, setAttempted] = useState(false)
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState("")
  const field = useRef<HTMLTextAreaElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const problem = declineProblem(reason)
  const shown = attempted || touched ? problem : undefined

  function close() {
    setOpen(false)
    setReason("")
    setTouched(false)
    setAttempted(false)
    setError("")
    if (done) {
      setDone(false)
      onDone()
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setAttempted(true)
    setError("")
    if (problem) {
      requestAnimationFrame(() => field.current?.focus())
      return
    }
    setSending(true)
    const result = await postLeave<object>({ action: "swapDecline", caseId, reason: trimLeaveText(reason) }, identity)
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <ResultView message={{ tone: "back", title: "已回覆不同意",
    text: <><strong>這件申請已退回申請人</strong>，對方會看到你的原因</> }} />
  else content = <>
    <ConfirmHead icon={Ban} message={{ tone: "bad", title: "確認不同意", facts: [["申請", subject]],
      text: <p>送出後<strong>這件申請退回申請人</strong>，對方會看到你的原因。</p> }} />
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} noValidate aria-busy={sending}>
      <div className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
        <Field name="reason" invalid={shown ? true : undefined} className={shared.field}>
          <FieldLabel className={panel.label}>不同意的原因<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Textarea ref={field} className={`${draft.note} ${shared.textarea}`} rows={3} autoResize required value={reason}
            placeholder={`例如當天已有安排，最多 ${declineTextLimit} 字`} enterKeyHint="enter" onBlur={() => setTouched(true)}
            onChange={(event) => {
              setReason(event.target.value)
              if (trimLeaveText(event.target.value)) setTouched(true)
              setError("")
            }} />
          {shown && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown}</FieldError>}
        </Field>
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="danger" disabled={sending} focusableWhenDisabled>
          <Ban size={18} aria-hidden="true" /><span>確認不同意</span>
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
      <LoadingFeedback message={sending ? "正在送出不同意…" : undefined} />
      <DialogTrigger render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="danger" disabled={disabled}
        aria-label={`不同意，${subject}`}>
        <Ban size={18} aria-hidden="true" /><span>不同意</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => field.current}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}
