"use client"

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs"
import { Textarea } from "@ui-sdk/react/textarea"
import { Check, ChevronDown, CircleAlert, CircleX, History, Link2, Link2Off, ListChecks, LockKeyhole, Unlink, X } from "lucide-react"
import { employmentLabels, eventTypeLabels, failureReasonLabels, filterCounts, isEventType, isRevokeReason, lineBindingTime,
  listFilters, matchesFilter, matchesSearch, missingData, noteLength, revokeNoteLimit, revokeReasons, type LineBindingEmployee,
  type LineBindingError, type LineBindingEvent, type LineBindingEventFilter, type LineBindingEventPage, type LineBindingEventsResult,
  type LineBindingOverview, type ListFilter, type RevokeReason } from "../lib/line-bindings"
import { LoadingFeedback } from "./loading-state"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import draft from "./roster-draft.module.css"
import styles from "./line-binding-admin.module.css"

type Notice = { text: string; error?: boolean }
type Log = LineBindingEventPage & { error?: string }
type Revoke = { bindingId: string; reason: RevokeReason; note: string | null }

const unavailableEvents: LineBindingError = { status: 503, error: "暫時無法讀取綁定紀錄，請稍後再試。" }
const unavailableRevoke: LineBindingError = { status: 503, error: "無法確認是否已解除綁定，請重新載入查看目前狀態後再試。" }
const reasonLabel = (reason: string | null) => revokeReasons.find((item) => item.value === reason)?.label ?? "未記錄原因"

async function post<T extends object>(body: object, fallback: LineBindingError): Promise<T | LineBindingError> {
  try {
    const response = await fetch("/api/admin/line-bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const result: T | { error?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") return { status: response.status, ...result, error: result.error }
    return response.ok ? result as T : fallback
  } catch {
    return fallback
  }
}

export function LineBindingAdmin({ initial, initialEvents }: { initial: LineBindingOverview; initialEvents: LineBindingEventsResult }) {
  const [overview, setOverview] = useState(initial)
  const [view, setView] = useState<"list" | "log">("list")
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<ListFilter>("all")
  const [pending, setPending] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  const [target, setTarget] = useState<LineBindingEmployee>()
  const [dialogPerson, setDialogPerson] = useState<LineBindingEmployee>()
  const [log, setLog] = useState<Log>(() =>
    "error" in initialEvents ? { events: [], nextCursor: null, error: initialEvents.error } : initialEvents)
  const [logFilter, setLogFilter] = useState<LineBindingEventFilter>({ type: null, employeeId: null })
  const [focusEvent, setFocusEvent] = useState<number>()
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const invoker = useRef<HTMLElement | null>(null)
  const revoked = useRef(false)
  const logStale = useRef(false)
  const eventList = useRef<HTMLOListElement>(null)

  const busy = pending !== undefined
  const counts = filterCounts(overview.employees, query)
  const visible = overview.employees.filter((person) => matchesSearch(person, query) && matchesFilter(person, filter))

  useEffect(() => {
    if (focusEvent === undefined) return
    eventList.current?.querySelector<HTMLElement>(`[data-event-id="${focusEvent}"]`)?.focus()
    setFocusEvent(undefined)
  }, [focusEvent])

  async function loadEvents(next: LineBindingEventFilter, before: number | null) {
    setPending("正在讀取綁定紀錄…")
    const result = await post<LineBindingEventPage>({ action: "events", ...next, before }, unavailableEvents)
    setPending(undefined)
    if ("error" in result) {
      setLog((current) => ({ ...current, error: result.error }))
      return
    }
    logStale.current = false
    setLog((current) => before === null ? result : { events: [...current.events, ...result.events], nextCursor: result.nextCursor })
    if (before !== null && result.events.length) setFocusEvent(result.events[0].id)
  }

  function changeLogFilter(next: LineBindingEventFilter) {
    setLogFilter(next)
    void loadEvents(next, null)
  }

  function openRevoke(person: LineBindingEmployee) {
    // The dialog has no trigger part, so remember the button that opened it for focus on close.
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    revoked.current = false
    setNotice(undefined)
    setDialogPerson(person)
    setTarget(person)
  }

  async function revoke(request: Revoke, person: LineBindingEmployee) {
    setPending("正在解除 LINE 綁定…")
    const result = await post<LineBindingOverview>({ action: "revoke", ...request }, unavailableRevoke)
    setPending(undefined)
    if ("error" in result) return result
    revoked.current = true
    logStale.current = true
    setOverview(result)
    setNotice({ text: `已解除 ${person.name}（${person.employeeNo}）的 LINE 綁定，這個 LINE 帳號已登入的裝置也一併登出。` })
    setTarget(undefined)
  }

  const filtered = logFilter.type !== null || logFilter.employeeId !== null

  return (
    <div className={styles.layout}>
      <LoadingFeedback message={pending} />
      <div role="status" aria-atomic="true">
        {notice && <p ref={noticeRef} tabIndex={-1} className={`notice ${notice.error ? "error" : "info"} ${styles.notice}`}>
          {notice.text}
        </p>}
      </div>

      <Tabs className={styles.tabs} value={view} onValueChange={(value) => {
        const next = value === "log" ? "log" : "list"
        setView(next)
        if (next === "log" && logStale.current) void loadEvents(logFilter, null)
      }}>
        <TabsList className={styles.tabList} aria-label="LINE 綁定管理項目">
          <TabsTab className={styles.tab} value="list"><ListChecks size={18} aria-hidden="true" />綁定清單</TabsTab>
          <TabsTab className={styles.tab} value="log"><History size={18} aria-hidden="true" />綁定紀錄</TabsTab>
        </TabsList>

        <TabsPanel className={styles.tabPanel} value="list">
          <div className={styles.panelBody}>
            <search className={`${panel.panel} ${styles.controls}`} aria-label="篩選員工">
              <Field className={styles.field}>
                <FieldLabel className={panel.label}>搜尋員工</FieldLabel>
                <FieldDescription className={styles.fieldHint}>輸入姓名、員工編號或單位。</FieldDescription>
                <Input className={`${draft.note} ${styles.search}`} type="search" name="q" value={query}
                  autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
                  onValueChange={setQuery} />
              </Field>
              <ListFilterGroup value={filter} counts={counts} change={setFilter} />
            </search>
            <p className={styles.resultCount} role="status">共 {visible.length} 位</p>
            {visible.length ? (
              <ul className={styles.cards}>
                {visible.map((person) => (
                  <li key={person.employeeId}>
                    <EmployeeCard person={person} self={person.employeeId === overview.viewerId} busy={busy}
                      revoke={() => openRevoke(person)} />
                  </li>
                ))}
              </ul>
            ) : <p className={styles.empty}>沒有符合條件的員工。</p>}
          </div>
        </TabsPanel>

        <TabsPanel className={styles.tabPanel} value="log">
          <div className={styles.panelBody}>
            <search className={`${panel.panel} ${styles.logFilters}`} aria-label="篩選綁定紀錄">
              <EventTypeSelect value={logFilter.type} disabled={busy}
                change={(type) => changeLogFilter({ ...logFilter, type })} />
              <EmployeeSelect employees={overview.employees} value={logFilter.employeeId} disabled={busy}
                change={(employeeId) => changeLogFilter({ ...logFilter, employeeId })} />
            </search>
            {log.error && <p className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{log.error}</p>}
            {log.events.length ? (
              <ol ref={eventList} className={styles.events} aria-label="綁定紀錄，由新到舊">
                {log.events.map((event) => <EventItem key={event.id} event={event} />)}
              </ol>
            ) : !log.error && <p className={styles.empty}>{filtered ? "沒有符合條件的紀錄。" : "目前還沒有綁定紀錄。"}</p>}
            {log.nextCursor !== null && (
              <Button className={`${buttons.basic} ${styles.more}`} data-tone="neutral" disabled={busy} focusableWhenDisabled
                onClick={() => void loadEvents(logFilter, log.nextCursor)}>
                <ChevronDown size={18} aria-hidden="true" /><span>載入更多</span>
              </Button>
            )}
          </div>
        </TabsPanel>
      </Tabs>

      <Dialog open={target !== undefined} presentation="auto" dismissible={!busy}
        onOpenChange={(open) => { if (!open && !busy) setTarget(undefined) }}
        onOpenChangeComplete={(open) => {
          // The page scroll is restored only after the dialog closes, so bring the result into view then.
          if (!open && revoked.current) noticeRef.current?.scrollIntoView({ block: "nearest" })
        }}>
        <DialogContent className={draft.dialog} finalFocus={() =>
          revoked.current ? noticeRef.current : invoker.current?.isConnected ? invoker.current : null}>
          <div className={draft.dialogStack}>
            <DialogTitle className={draft.dialogTitle}>解除 LINE 綁定</DialogTitle>
            <DialogDescription className={draft.description}>
              {dialogPerson && <strong className={styles.subject}>{dialogPerson.name}（{dialogPerson.employeeNo}）· {dialogPerson.unit}</strong>}
              解除後，這個 LINE 帳號在所有裝置上的登入會立即結束。員工需重新比對身分證字號與出生日期，才能以新的 LINE 帳號綁定。
            </DialogDescription>
            {target?.binding && <RevokeForm key={target.binding.id} saving={busy}
              submit={(reason, note) => revoke({ bindingId: target.binding!.id, reason, note }, target)} />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ListFilterGroup({ value, counts, change }: { value: ListFilter; counts: Record<ListFilter, number>; change(filter: ListFilter): void }) {
  return (
    <Field className={styles.field}>
      <FieldLabel className={panel.label}>顯示範圍</FieldLabel>
      <RadioGroup className={styles.radioGroup} name="filter" value={value}
        onValueChange={(next) => {
          const option = listFilters.find((item) => item.value === next)
          if (option) change(option.value)
        }}>
        {listFilters.map((option) => (
          <label className={styles.radioOption} key={option.value}>
            <Radio value={option.value}><RadioIndicator /></Radio>
            <span className={styles.optionText}>{option.label}</span>
            <span className={panel.count}>{counts[option.value]}<span className="sr-only">位</span></span>
          </label>
        ))}
      </RadioGroup>
    </Field>
  )
}

function EmployeeCard({ person, self, busy, revoke }: { person: LineBindingEmployee; self: boolean; busy: boolean; revoke(): void }) {
  const missing = missingData(person)
  const { binding } = person
  return (
    <article className={styles.card} data-bound={binding ? true : undefined} aria-label={`${person.name}（${person.employeeNo}）`}>
      <header>
        <h3>{person.name}<span className={styles.number}>{person.employeeNo}</span></h3>
        <span className={styles.badge} data-bound={binding ? true : undefined}>
          {binding ? <Link2 size={16} aria-hidden="true" /> : <Link2Off size={16} aria-hidden="true" />}
          {binding ? "已綁定" : "未綁定"}
        </span>
      </header>
      <dl className={styles.facts}>
        <div><dt>單位</dt><dd>{person.unit} · {employmentLabels[person.employment]}</dd></div>
        <div><dt>LINE</dt><dd>{binding ? `${lineBindingTime(binding.boundAt)} 綁定 · 帳號末碼 ${binding.lineTail}` : "尚未綁定"}</dd></div>
        <div>
          <dt>主檔資料</dt>
          <dd data-missing={missing.length ? true : undefined}>
            {missing.length ? <><CircleAlert size={16} aria-hidden="true" />缺少{missing.join("與")}，需洽資訊單位補登</>
              : "身分證字號與出生日期皆已登錄"}
          </dd>
        </div>
      </dl>
      {person.employment === "resigned" && binding && <p className={styles.callout}>已離職，無法再登入；建議解除綁定。</p>}
      {binding && (self
        ? <p className={styles.meta}>本人的綁定需由另一位系統管理者解除。</p>
        : <footer>
          <Button className={buttons.basic} data-tone="danger" disabled={busy} focusableWhenDisabled onClick={revoke}>
            <Unlink size={18} aria-hidden="true" /><span>解除綁定<span className="sr-only">：{person.name}（{person.employeeNo}）</span></span>
          </Button>
        </footer>)}
    </article>
  )
}

function EventItem({ event }: { event: LineBindingEvent }) {
  const icon = { bound: Link2, revoked: Unlink, match_failed: CircleX, locked: LockKeyhole }[event.type]
  const Icon = icon
  const subject = event.employee
    ? `${event.employee.name}（${event.employee.employeeNo}）· ${event.employee.unit}`
    : "未對應到員工"
  let detail: ReactNode
  switch (event.type) {
    case "bound":
      detail = <p>LINE 帳號末碼 {event.lineTail}</p>
      break
    case "revoked":
      detail = <>
        <p>{event.actor ? `由 ${event.actor.name}（${event.actor.employeeNo}）解除` : "解除者未記錄"} · 原因：{reasonLabel(event.reason)}</p>
        {event.note && <p>備註：{event.note}</p>}
        <p>LINE 帳號末碼 {event.lineTail}</p>
      </>
      break
    case "match_failed":
      detail = <p>原因：{failureReasonLabels[event.reason ?? ""] ?? "未記錄原因"} · LINE 帳號末碼 {event.lineTail}</p>
      break
    case "locked":
      detail = <p>這個 LINE 帳號驗證失敗達 5 次，鎖定至這次驗證期限結束 · LINE 帳號末碼 {event.lineTail}</p>
      break
  }
  return (
    <li className={styles.event} data-event-id={event.id} data-type={event.type} tabIndex={-1}>
      <div className={styles.eventHead}>
        <span className={styles.eventType} data-type={event.type}><Icon size={16} aria-hidden="true" />{eventTypeLabels[event.type]}</span>
        <time dateTime={event.occurredAt}>{lineBindingTime(event.occurredAt)}</time>
      </div>
      <p className={styles.eventSubject}>{subject}</p>
      <div className={styles.eventDetail}>{detail}</div>
    </li>
  )
}

function FilterSelect({ label, items, value, disabled, change }: {
  label: string
  items: { value: string; label: string }[]
  value: string
  disabled: boolean
  change(value: string): void
}) {
  const selected = items.find((item) => item.value === value)
  return (
    <Select items={items} value={value} presentation="auto" disabled={disabled} onValueChange={(next) => {
      if (next !== null) change(next)
    }}>
      <div className={styles.selectField}>
        <SelectLabel className={panel.label}>{label}</SelectLabel>
        <SelectTrigger className={panel.trigger} title={selected?.label}>
          <SelectValue className={panel.triggerValue}>{() => selected?.label}</SelectValue>
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
      </div>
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

function EventTypeSelect({ value, disabled, change }: {
  value: LineBindingEventFilter["type"]
  disabled: boolean
  change(type: LineBindingEventFilter["type"]): void
}) {
  const items = [{ value: "all", label: "全部事件" },
    ...Object.entries(eventTypeLabels).map(([type, label]) => ({ value: type, label }))]
  return <FilterSelect label="事件類型" items={items} value={value ?? "all"} disabled={disabled}
    change={(next) => change(isEventType(next) ? next : null)} />
}

function EmployeeSelect({ employees, value, disabled, change }: {
  employees: LineBindingEmployee[]
  value: number | null
  disabled: boolean
  change(employeeId: number | null): void
}) {
  const items = [{ value: "all", label: "全部員工" },
    ...employees.map((person) => ({ value: String(person.employeeId), label: `${person.name}（${person.employeeNo}）· ${person.unit}` }))]
  return <FilterSelect label="員工" items={items} value={value === null ? "all" : String(value)} disabled={disabled}
    change={(next) => change(next === "all" ? null : Number(next))} />
}

function RevokeForm({ saving, submit }: {
  saving: boolean
  submit(reason: RevokeReason, note: string | null): Promise<LineBindingError | undefined>
}) {
  const [reason, setReason] = useState<RevokeReason | null>(null)
  const [note, setNote] = useState("")
  const [errors, setErrors] = useState<{ reason?: string; note?: string; form?: string }>({})
  const [focusRequest, setFocusRequest] = useState(0)
  const reasonGroup = useRef<HTMLDivElement>(null)
  const noteField = useRef<HTMLTextAreaElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const length = noteLength(note)

  useEffect(() => {
    if (!focusRequest) return
    if (errors.reason) reasonGroup.current?.querySelector<HTMLElement>('[role="radio"]')?.focus()
    else if (errors.note) noteField.current?.focus()
    else if (errors.form) formError.current?.focus()
  }, [focusRequest]) // eslint-disable-line react-hooks/exhaustive-deps

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const issues = {
      reason: reason ? undefined : "請選擇解除原因。",
      note: length > revokeNoteLimit ? `備註最多 ${revokeNoteLimit} 字。` : undefined,
    }
    if (!reason || issues.note) {
      setErrors(issues)
      setFocusRequest((count) => count + 1)
      return
    }
    const problem = await submit(reason, note.trim() || null)
    if (problem) {
      setErrors(problem.field ? { [problem.field]: problem.error } : { form: problem.error })
      setFocusRequest((count) => count + 1)
    }
  }

  return (
    <form className={draft.form} method="post" action="/api/admin/line-bindings" onSubmit={send} noValidate aria-busy={saving}>
      <div className={`${draft.fields} ${styles.fields}`} inert={saving}>
        {errors.form && <p ref={formError} tabIndex={-1} className="notice error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />{errors.form}
        </p>}
        <Field name="reason" invalid={errors.reason ? true : undefined} className={styles.field}>
          <FieldLabel className={panel.label}>解除原因（必填）</FieldLabel>
          <RadioGroup ref={reasonGroup} className={styles.radioGroup} value={reason} required
            onValueChange={(next) => {
              setReason(isRevokeReason(next) ? next : null)
              setErrors((current) => ({ ...current, reason: undefined, form: undefined }))
            }}>
            {revokeReasons.map((option) => (
              <label className={styles.radioOption} key={option.value}>
                <Radio value={option.value}><RadioIndicator /></Radio>
                <span className={styles.optionText}>{option.label}</span>
              </label>
            ))}
          </RadioGroup>
          {errors.reason && <FieldError match className={styles.error}><CircleAlert size={16} aria-hidden="true" />{errors.reason}</FieldError>}
        </Field>
        <Field name="note" invalid={errors.note ? true : undefined} className={styles.field}>
          <FieldLabel className={panel.label}>備註（選填）</FieldLabel>
          <FieldDescription className={styles.fieldHint}>最多 {revokeNoteLimit} 字，目前 {length} 字。</FieldDescription>
          <Textarea ref={noteField} className={`${draft.note} ${styles.textarea}`} rows={3} value={note} maxLength={revokeNoteLimit}
            onValueChange={(value) => {
              setNote(value)
              if (errors.note || errors.form) setErrors((current) => ({ ...current, note: undefined, form: undefined }))
            }} />
          {errors.note && <FieldError match className={styles.error}><CircleAlert size={16} aria-hidden="true" />{errors.note}</FieldError>}
        </Field>
      </div>
      <div className={styles.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="danger" type="submit" disabled={saving} focusableWhenDisabled>
          <Unlink size={18} aria-hidden="true" /><span>確認解除綁定</span>
        </Button>
      </div>
    </form>
  )
}
