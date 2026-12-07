"use client"

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react"
import { Button } from "@ui-sdk/react/button"
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxItemIndicator, ComboboxList,
  ComboboxTrigger } from "@ui-sdk/react/combobox"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs"
import { Textarea } from "@ui-sdk/react/textarea"
import { Check, ChevronDown, CircleAlert, History, UserMinus, UserPlus, UsersRound, X } from "lucide-react"
import { accessLevels, accessNoteLimit, accessTime, employmentLabels, grantBlocker, levelLabels, noteFits, noteLength,
  trimNote, type AccessError, type AccessEvent, type AccessFeature, type AccessGrant, type AccessOverview,
  type AccessRequest } from "../lib/feature-access"
import { LoadingFeedback } from "./loading-state"
import buttons from "./action-button.module.css"
import identity from "./admin-identity.module.css"
import shared from "./line-binding-admin.module.css"
import action from "./roster-approval.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./feature-access-admin.module.css"

type Notice = { text: string; error?: boolean }
type Target = { kind: "grant" } | { kind: "revoke"; grant: AccessGrant }
type FieldErrors = { employee?: string; note?: string; form?: string }

const unavailable: AccessError = { status: 503, error: "無法確認授權是否已變更，請重新載入查看目前狀態後再試。" }
const historyLimit = 200

async function post(body: AccessRequest): Promise<AccessOverview | AccessError> {
  try {
    const response = await fetch("/api/admin/feature-access", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const result: AccessOverview | { error?: unknown; field?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") {
      const field = result.field === "note" || result.field === "employee" ? result.field : undefined
      return { status: response.status, error: result.error, ...(field && { field }) }
    }
    return response.ok ? result as AccessOverview : unavailable
  } catch {
    return unavailable
  }
}

const person = (value: { name: string; employeeNo: string }) => `${value.name}（${value.employeeNo}）`

export function FeatureAccessAdmin({ initial }: { initial: AccessOverview }) {
  const [overview, setOverview] = useState(initial)
  const [featureKey, setFeatureKey] = useState(initial.features[0]?.key)
  const [view, setView] = useState<"members" | "history">("members")
  const [pending, setPending] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  const [target, setTarget] = useState<Target>()
  // Keeps the dialog's content while it animates closed.
  const [shown, setShown] = useState<Target>()
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const invoker = useRef<HTMLElement | null>(null)
  const changed = useRef(false)

  const busy = pending !== undefined
  const feature = overview.features.find((item) => item.key === featureKey) ?? overview.features[0]
  if (!feature) return <p className={shared.empty}>目前沒有需要授權的功能。</p>

  function open(next: Target) {
    // The dialog has no trigger part, so remember the button that opened it for focus on close.
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    changed.current = false
    setNotice(undefined)
    setShown(next)
    setTarget(next)
  }

  async function submit(request: AccessRequest, done: string) {
    setPending(request.action === "grant" ? "正在指定人員…" : "正在移除指定…")
    const result = await post(request)
    setPending(undefined)
    if ("error" in result) return result
    changed.current = true
    setOverview(result)
    setNotice({ text: done })
    setTarget(undefined)
  }

  const levels = accessLevels.filter((level) => feature.defaultLevels.includes(level))

  return (
    <div className={shared.layout}>
      <LoadingFeedback message={pending} />
      <div role="status" aria-atomic="true">
        {notice && <p ref={noticeRef} tabIndex={-1} className={`notice ${notice.error ? "error" : "info"} ${shared.notice}`}>
          {notice.text}
        </p>}
      </div>

      <div className={`${panel.panel} ${styles.summary}`}>
        {overview.features.length > 1
          ? <FeatureSelect features={overview.features} value={feature.key} disabled={busy} change={setFeatureKey} />
          : <p className={styles.featureTitle}>{feature.title}</p>}
        <p className={shared.fieldHint}>
          {feature.description}。依職務開放給{levels.map((level) => levelLabels[level]).join("、")}
          {feature.allowGrant ? "，也可個別指定人員。" : "，不開放個別指定。"}
        </p>
      </div>

      <Tabs className={shared.tabs} value={view} onValueChange={(value) => setView(value === "history" ? "history" : "members")}>
        <TabsList className={shared.tabList} aria-label="功能使用授權項目">
          <TabsTab className={shared.tab} value="members"><UsersRound size={18} aria-hidden="true" />使用人員</TabsTab>
          <TabsTab className={shared.tab} value="history"><History size={18} aria-hidden="true" />授權紀錄</TabsTab>
        </TabsList>

        <TabsPanel className={shared.tabPanel} value="members">
          <div className={shared.panelBody}>
            <section className={styles.section} aria-labelledby="access-by-level">
              <h2 id="access-by-level" className={styles.sectionTitle}>依職務自動判定</h2>
              <p className={shared.fieldHint}>依目前的主管指派與系統管理者授權判定，職務異動後自動更新。</p>
              <div className={styles.levels}>
                {levels.map((level) => {
                  const members = feature.members.filter((member) => member.levels.includes(level))
                  return (
                    <div className={styles.level} key={level}>
                      <h3>{levelLabels[level]}<span className={panel.count}>{members.length}<span className="sr-only">位</span></span></h3>
                      {members.length ? (
                        <ul className={styles.people}>
                          {members.map((member) => (
                            <li key={member.employeeId}>
                              <span className={styles.name}>{member.name}</span>
                              <span className={shared.number}>{member.employeeNo}</span>
                              <span className={styles.unit}>{member.unit}</span>
                            </li>
                          ))}
                        </ul>
                      ) : <p className={shared.empty}>目前沒有人員。</p>}
                    </div>
                  )
                })}
              </div>
            </section>

            <section className={styles.section} aria-labelledby="access-granted">
              <div className={styles.sectionHead}>
                <h2 id="access-granted" className={styles.sectionTitle}>個別指定</h2>
                {feature.allowGrant && (
                  <Button className={buttons.basic} data-tone="primary" disabled={busy} focusableWhenDisabled
                    onClick={() => open({ kind: "grant" })}>
                    <UserPlus size={18} aria-hidden="true" /><span>指定人員</span>
                  </Button>
                )}
              </div>
              {!feature.allowGrant ? <p className={shared.empty}>這個功能不開放個別指定。</p>
                : feature.grants.length ? (
                  <ul className={shared.cards}>
                    {feature.grants.map((grant) => (
                      <li key={grant.grantId}>
                        <GrantCard grant={grant} busy={busy} revoke={() => open({ kind: "revoke", grant })} />
                      </li>
                    ))}
                  </ul>
                ) : <p className={shared.empty}>目前沒有個別指定的人員。</p>}
            </section>
          </div>
        </TabsPanel>

        <TabsPanel className={shared.tabPanel} value="history">
          <div className={shared.panelBody}>
            {feature.history.length ? (
              <ol className={shared.events} aria-label="授權紀錄，由新到舊">
                {feature.history.map((event) => <EventItem key={event.id} event={event} />)}
              </ol>
            ) : <p className={shared.empty}>目前還沒有授權紀錄。</p>}
            {feature.history.length >= historyLimit && <p className={shared.meta}>只顯示最近 {historyLimit} 筆紀錄。</p>}
          </div>
        </TabsPanel>
      </Tabs>

      <Dialog open={target !== undefined} presentation="auto" dismissible={!busy}
        onOpenChange={(next) => { if (!next && !busy) setTarget(undefined) }}
        onOpenChangeComplete={(next) => {
          // The page scroll is restored only after the dialog closes, so bring the result into view then.
          if (!next && changed.current) noticeRef.current?.scrollIntoView({ block: "nearest" })
        }}>
        <DialogContent className={draft.dialog} finalFocus={() =>
          changed.current ? noticeRef.current : invoker.current?.isConnected ? invoker.current : null}>
          <div className={`${draft.dialogStack} ${styles.stack}`}>
            {shown?.kind === "revoke" ? <>
              <DialogTitle className={draft.dialogTitle}>移除個別指定</DialogTitle>
              <DialogDescription className={draft.description}>
                <strong className={shared.subject}>{person(shown.grant.employee)} · {shown.grant.employee.unit}</strong>
                移除後，這位員工下次開啟「{feature.title}」時就無法使用。紀錄會保留在授權紀錄。
              </DialogDescription>
              {target?.kind === "revoke" && <NoteForm key={target.grant.grantId} saving={busy} tone="danger"
                label="移除原因（必填）" emptyError="請填寫移除原因。" submitLabel="確認移除"
                submit={(note) => submit({ action: "revoke", grantId: target.grant.grantId, note },
                  `已移除 ${person(target.grant.employee)} 的「${feature.title}」使用權。`)} />}
            </> : <>
              <DialogTitle className={draft.dialogTitle}>指定人員</DialogTitle>
              <DialogDescription className={draft.description}>
                被指定的員工可以使用「{feature.title}」。只能指定在職員工，依職務已可使用的人不需指定。
              </DialogDescription>
              {target?.kind === "grant" && <GrantForm feature={feature} overview={overview} saving={busy}
                submit={(employeeId, note) => {
                  const chosen = overview.employees.find((item) => item.employeeId === employeeId)
                  return submit({ action: "grant", feature: feature.key, employeeId, note },
                    `已指定 ${chosen ? person(chosen) : "這位員工"} 使用「${feature.title}」。`)
                }} />}
            </>}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function FeatureSelect({ features, value, disabled, change }: {
  features: AccessFeature[]
  value: string
  disabled: boolean
  change(key: string): void
}) {
  const items = features.map((item) => ({ value: item.key, label: item.title }))
  const selected = items.find((item) => item.value === value)
  return (
    <Select items={items} value={value} presentation="auto" disabled={disabled} onValueChange={(next) => {
      if (next !== null) change(next)
    }}>
      <div className={shared.selectField}>
        <SelectLabel className={panel.label}>功能</SelectLabel>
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

function GrantCard({ grant, busy, revoke }: { grant: AccessGrant; busy: boolean; revoke(): void }) {
  const { employee, grantedBy } = grant
  return (
    <article className={shared.card} aria-label={person(employee)}>
      <header>
        <h3>{employee.name}<span className={shared.number}>{employee.employeeNo}</span></h3>
        {employee.employment !== "active" && (
          <span className={styles.warning}>{employmentLabels[employee.employment]}，目前無法使用</span>
        )}
      </header>
      <dl className={shared.facts}>
        <div><dt>單位</dt><dd>{employee.unit}</dd></div>
        <div><dt>指定</dt><dd>{accessTime(grant.grantedAt)} · 由 {person(grantedBy)}</dd></div>
        <div><dt>備註</dt><dd>{grant.note}</dd></div>
      </dl>
      <footer>
        <Button className={buttons.basic} data-tone="danger" disabled={busy} focusableWhenDisabled onClick={revoke}>
          <UserMinus size={18} aria-hidden="true" /><span>移除<span className="sr-only">：{person(employee)}</span></span>
        </Button>
      </footer>
    </article>
  )
}

function EventItem({ event }: { event: AccessEvent }) {
  const granted = event.type === "granted"
  const Icon = granted ? UserPlus : UserMinus
  return (
    <li className={shared.event}>
      <div className={shared.eventHead}>
        <span className={`${shared.eventType} ${styles.eventType}`} data-type={event.type}>
          <Icon size={16} aria-hidden="true" />{granted ? "指定" : "移除"}
        </span>
        <time dateTime={event.at}>{accessTime(event.at)}</time>
      </div>
      <p className={shared.eventSubject}>{person(event.employee)} · {event.employee.unit}</p>
      <div className={shared.eventDetail}>
        <p>由 {person(event.actor)}{granted ? "指定" : "移除"}</p>
        <p>{granted ? "備註" : "原因"}：{event.note}</p>
      </div>
    </li>
  )
}

function useFocusFirstError(errors: FieldErrors, targets: Partial<Record<keyof FieldErrors, () => HTMLElement | null>>) {
  const [request, setRequest] = useState(0)
  useEffect(() => {
    if (!request) return
    const first = (["employee", "note", "form"] as const).find((key) => errors[key] && targets[key])
    if (first) targets[first]?.()?.focus()
  }, [request]) // eslint-disable-line react-hooks/exhaustive-deps
  return () => setRequest((count) => count + 1)
}

function NoteField({ label, value, error, change, field }: {
  label: string
  value: string
  error?: string
  change(value: string): void
  field: RefObject<HTMLTextAreaElement | null>
}) {
  return (
    <Field name="note" invalid={error ? true : undefined} className={shared.field}>
      <FieldLabel className={panel.label}>{label}</FieldLabel>
      <FieldDescription className={shared.fieldHint}>最多 {accessNoteLimit} 字，目前 {noteLength(value)} 字。</FieldDescription>
      <Textarea ref={field} className={`${draft.note} ${shared.textarea}`} rows={3} value={value} required
        maxLength={accessNoteLimit} onValueChange={change} />
      {error && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{error}</FieldError>}
    </Field>
  )
}

function FormError({ text, ref }: { text?: string; ref: RefObject<HTMLParagraphElement | null> }) {
  return text ? <p ref={ref} tabIndex={-1} className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{text}</p> : null
}

function GrantForm({ feature, overview, saving, submit }: {
  feature: AccessFeature
  overview: AccessOverview
  saving: boolean
  submit(employeeId: number, note: string): Promise<AccessError | undefined>
}) {
  const [chosen, setChosen] = useState<string | null>(null)
  const [note, setNote] = useState("")
  const [errors, setErrors] = useState<FieldErrors>({})
  const personField = useRef<HTMLInputElement>(null)
  const noteField = useRef<HTMLTextAreaElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const focusError = useFocusFirstError(errors, {
    employee: () => personField.current, note: () => noteField.current, form: () => formError.current,
  })
  const items = overview.employees.map((employee) => ({
    value: String(employee.employeeId),
    label: `${person(employee)} · ${employee.unit}`,
    blocker: grantBlocker(feature, employee),
  }))

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const issues: FieldErrors = {
      employee: chosen ? undefined : "請選擇要指定的員工。",
      note: noteFits(note) ? undefined : `請填寫備註，最多 ${accessNoteLimit} 字。`,
    }
    if (issues.employee || issues.note) {
      setErrors(issues)
      focusError()
      return
    }
    const problem = await submit(Number(chosen), trimNote(note))
    if (problem) {
      setErrors(problem.field ? { [problem.field]: problem.error } : { form: problem.error })
      focusError()
    }
  }

  return (
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/admin/feature-access" onSubmit={send} noValidate aria-busy={saving}>
      <div className={`${draft.fields} ${shared.fields} ${styles.fields}`} inert={saving}>
        <FormError text={errors.form} ref={formError} />
        <Field name="employee" invalid={errors.employee ? true : undefined} className={`${shared.field} ${styles.employee}`}>
          <FieldLabel className={panel.label}>員工（必填）</FieldLabel>
          <FieldDescription className={shared.fieldHint}>輸入姓名、員工編號或單位，清單只列出在職員工。</FieldDescription>
          <Combobox value={chosen} required onValueChange={(value) => {
            setChosen(value)
            setErrors((current) => ({ ...current, employee: undefined, form: undefined }))
          }}>
            <div className={identity.inputRow}>
              <ComboboxInput ref={personField} className={action.input} placeholder="輸入姓名、員編或單位" />
              <ComboboxTrigger render={<Button />} type="button" className={action.action} aria-label="顯示在職員工">
                <ChevronDown size={18} aria-hidden="true" />
              </ComboboxTrigger>
            </div>
            <ComboboxContent className={`${panel.options} ${identity.results}`} sideOffset={6} collisionPadding={12}>
              <ComboboxEmpty className={identity.empty}>沒有符合的在職員工。</ComboboxEmpty>
              <ComboboxList>
                {items.map((item) => (
                  <ComboboxItem className={panel.option} key={item.value} value={item.value} label={item.label}
                    disabled={Boolean(item.blocker)}>
                    <span className={panel.value}>
                      {item.label}
                      {item.blocker && <span className={styles.blocker}>{item.blocker}</span>}
                    </span>
                    <ComboboxItemIndicator className={panel.indicator}><Check size={15} aria-hidden="true" /></ComboboxItemIndicator>
                  </ComboboxItem>
                ))}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
          {errors.employee && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{errors.employee}</FieldError>}
        </Field>
        <NoteField label="備註（必填）" value={note} error={errors.note} field={noteField} change={(value) => {
          setNote(value)
          if (errors.note || errors.form) setErrors((current) => ({ ...current, note: undefined, form: undefined }))
        }} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
          <UserPlus size={18} aria-hidden="true" /><span>確認指定</span>
        </Button>
      </div>
    </form>
  )
}

function NoteForm({ saving, tone, label, emptyError, submitLabel, submit }: {
  saving: boolean
  tone: "danger"
  label: string
  emptyError: string
  submitLabel: string
  submit(note: string): Promise<AccessError | undefined>
}) {
  const [note, setNote] = useState("")
  const [errors, setErrors] = useState<FieldErrors>({})
  const noteField = useRef<HTMLTextAreaElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const focusError = useFocusFirstError(errors, { note: () => noteField.current, form: () => formError.current })

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!noteFits(note)) {
      setErrors({ note: noteLength(note) ? `最多 ${accessNoteLimit} 字。` : emptyError })
      focusError()
      return
    }
    const problem = await submit(trimNote(note))
    if (problem) {
      setErrors(problem.field === "note" ? { note: problem.error } : { form: problem.error })
      focusError()
    }
  }

  return (
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/admin/feature-access" onSubmit={send} noValidate aria-busy={saving}>
      <div className={`${draft.fields} ${shared.fields} ${styles.fields}`} inert={saving}>
        <FormError text={errors.form} ref={formError} />
        <NoteField label={label} value={note} error={errors.note} field={noteField} change={(value) => {
          setNote(value)
          if (errors.note || errors.form) setErrors({})
        }} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone={tone} type="submit" disabled={saving} focusableWhenDisabled>
          <UserMinus size={18} aria-hidden="true" /><span>{submitLabel}</span>
        </Button>
      </div>
    </form>
  )
}
