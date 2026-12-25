"use client"

import { Fragment, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Input } from "@ui-sdk/react/input"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, CircleAlert, Copy, Eye, EyeOff, Pencil, Plus, RotateCcw, Save,
  Trash2, X, type LucideIcon } from "lucide-react"
import { clockTime, dayMinutes, durationLabel, rangeLabel, rosterAllowanceNote, rosterHours, segmentRanges } from "../lib/roster-calendar"
import { rosterCodePattern, rosterSegmentIssue, type RosterSegment } from "../lib/roster-draft"
import { dutyBadge } from "../lib/duty"
import { dutyMinutes, shiftNameLimit, shiftNoteLimit, shiftSegmentLimit, shiftTypeTitle, type ShiftTypeError, type ShiftTypeField,
  type ShiftTypeOverview, type ShiftTypeRequest, type ShiftTypeResult, type ShiftTypeSegment, type ShiftTypeSetting,
  type ShiftTypeUnit } from "../lib/shift-types"
import { LoadingFeedback } from "./loading-state"
import { ShiftChip } from "./shift-chip"
import { TimeFields } from "./shift-segment-fields"
import { Notice } from "./notice"
import { ConfirmHead, Emphasis, type Fact } from "./message"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import draft from "./roster-draft.module.css"
import dialog from "./shift-dialog.module.css"
import styles from "./shift-type-settings.module.css"

type Scope = "default" | number
type Editor = { key: number; shift?: ShiftTypeSetting }
type Notice = { text: string; error?: boolean }
type Send = (request: ShiftTypeRequest, progress: string, done: string) => Promise<ShiftTypeError | undefined>

const unavailable: ShiftTypeError = { status: 503, error: "班別尚未儲存，請重新載入確認目前的設定後再試。" }
const blankSegment: RosterSegment = { start: "", end: "", startNextDay: false, endNextDay: false }

export function ShiftTypeSettings({ initial }: { initial: ShiftTypeOverview }) {
  const [overview, setOverview] = useState(initial)
  const [scope, setScope] = useState<Scope>("default")
  const [pending, setPending] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  const [editor, setEditor] = useState<Editor>()
  const [dirty, setDirty] = useState(false)
  const [dismissMessage, setDismissMessage] = useState("")
  const [inactiveOpen, setInactiveOpen] = useState(false)
  const [refocus, setRefocus] = useState<{ id: number; direction: "up" | "down" }>()
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const editorKey = useRef(0)
  const invoker = useRef<HTMLElement | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const lastDefaultId = useId()

  const unit = scope === "default" ? undefined : overview.units.find((item) => item.id === scope)
  const unitId = unit?.id ?? null
  const scoped = overview.shifts.filter((shift) => shift.unitId === unitId)
  // 值班 is no shift: a unit with 值班 alone still uses the hospital's shifts.
  const active = scoped.filter((shift) => shift.active && !shift.duty)
  const duties = scoped.filter((shift) => shift.active && shift.duty)
  const inactive = scoped.filter((shift) => !shift.active)
  const defaultActive = overview.shifts.filter((shift) => shift.unitId === null && shift.active)
  const scopeName = unit?.name ?? "預設班別"
  const busy = pending !== undefined

  useEffect(() => {
    // Browsers without hidden="until-found" cannot reveal retired shifts through find in page, so show them.
    if (!("onbeforematch" in HTMLElement.prototype)) setInactiveOpen(true)
  }, [])

  useEffect(() => {
    if (!refocus) return
    listRef.current?.querySelector<HTMLElement>(`[data-shift-id="${refocus.id}"] [data-move="${refocus.direction}"]`)?.focus()
    setRefocus(undefined)
  }, [refocus])

  const send: Send = async (request, progress, done) => {
    setPending(progress)
    setNotice(undefined)
    try {
      const response = await fetch("/api/admin/shift-types", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      })
      const result: ShiftTypeResult = await response.json()
      if ("error" in result) return result
      if (!response.ok) return unavailable
      setOverview(result)
      setNotice({ text: done })
    } catch {
      return unavailable
    } finally {
      setPending(undefined)
    }
  }

  async function act(request: ShiftTypeRequest, progress: string, done: string) {
    const problem = await send(request, progress, done)
    if (problem) setNotice({ text: problem.error, error: true })
    if (request.action === "move" && !problem) setRefocus({ id: request.id, direction: request.direction })
    else requestAnimationFrame(() => noticeRef.current?.focus({ preventScroll: false }))
  }

  function openEditor(shift?: ShiftTypeSetting) {
    // The dialog has no trigger part, so remember the button that opened it for focus on close.
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    editorKey.current += 1
    setDirty(false)
    setDismissMessage("")
    setNotice(undefined)
    setEditor({ key: editorKey.current, shift })
  }

  async function saveEditor(request: ShiftTypeRequest, title: string) {
    const created = request.action === "create"
    const problem = await send(request, created ? "正在新增班別…" : "正在儲存班別…", `${created ? "已新增" : "已更新"}「${title}」。`)
    if (!problem) {
      setEditor(undefined)
      setDirty(false)
    }
    return problem
  }

  const toggle = (shift: ShiftTypeSetting) => act(
    { action: "setActive", id: shift.id, revision: shift.revision, active: !shift.active },
    shift.active ? "正在停用班別…" : "正在啟用班別…",
    shift.active ? `已停用「${shiftTypeTitle(shift)}」。已排的班次不受影響。` : `已啟用「${shiftTypeTitle(shift)}」。`,
  )
  const move = (shift: ShiftTypeSetting, direction: "up" | "down") => act(
    { action: "move", id: shift.id, revision: shift.revision, direction },
    "正在調整順序…",
    `已將「${shiftTypeTitle(shift)}」${direction === "up" ? "上移" : "下移"}。`,
  )

  const unitsOnDefault = overview.units.filter((item) => item.mode === "default").length
  const status = !unit ? `未設定專屬班別的單位都會使用這份清單，目前共 ${unitsOnDefault} 個單位。`
    : active.length ? `此單位使用專屬班別（${active.length} 個啟用中）。`
    : `此單位使用預設班別（${defaultActive.length} 個啟用中）。可複製後個別修改，或新增此單位專屬的班別。`

  return (
    <div className={styles.layout}>
      <LoadingFeedback message={pending} />
      <section className={`${panel.panel} ${styles.scope}`} aria-label="班別清單範圍">
        <UnitSelect units={overview.units} scope={unit ? unit.id : "default"} disabled={busy} change={(next) => {
          setScope(next)
          setNotice(undefined)
        }} />
        <p className={styles.status}>{status}</p>
        <div className={styles.toolbar}>
          <Button ref={addButton} className={buttons.basic} data-tone="primary" disabled={busy} onClick={() => openEditor()}>
            <Plus size={18} aria-hidden="true" /><span>新增班別</span>
          </Button>
          {unit && !active.length && (
            <Button className={buttons.basic} data-tone="neutral" disabled={busy || !defaultActive.length} onClick={() => act(
              { action: "copyDefault", unitId: unit.id }, "正在複製預設班別…",
              `已將 ${defaultActive.length} 個預設班別複製為「${unit.name}」的專屬班別。`,
            )}>
              <Copy size={18} aria-hidden="true" /><span>複製預設班別</span>
            </Button>
          )}
          {unit && active.length > 0 && (
            <Confirm tone="danger" icon={RotateCcw} label="改回預設班別" disabled={busy}
              title="改回預設班別" confirm="停用專屬班別" facts={[["單位", unit.name], ["停用", `全部 ${active.length} 個專屬班別`]]}
              description="班表選單**改用預設班別**。已排的班次不受影響，之後仍可在「已停用」重新啟用。"
              run={() => act({ action: "revertDefault", unitId: unit.id }, "正在改回預設班別…",
                `「${unit.name}」已改回預設班別。專屬班別已停用。`)} />
          )}
        </div>
        <div role="status" aria-atomic="true">
          {notice && <Notice ref={noticeRef} tabIndex={-1} tone={notice.error ? "error" : "done"} className={styles.notice} text={notice.text} />}
        </div>
      </section>

      <div ref={listRef} className={styles.lists}>
        <section aria-labelledby="active-shift-title">
          <div className={styles.sectionHeader}>
            <h2 id="active-shift-title">啟用中的班別</h2>
            <span className={panel.count}>{active.length}</span>
          </div>
          {active.length ? (
            <ul className={styles.cards} role="list">
              {active.map((shift, index) => {
                const lastDefault = !unit && active.length === 1
                const lastOwn = Boolean(unit) && active.length === 1
                return (
                  <li key={shift.id} data-shift-id={shift.id}>
                    <ShiftCard shift={shift}>
                      <CardButton tone="neutral" icon={<Pencil size={18} aria-hidden="true" />} label="編輯" shift={shift}
                        disabled={busy} onClick={() => openEditor(shift)} />
                      {lastOwn ? (
                        <Confirm tone="danger" icon={EyeOff} label="停用" shift={shift} disabled={busy}
                          title="停用最後一個專屬班別" confirm="停用並改用預設班別"
                          facts={[["單位", scopeName], ["停用", shiftTypeTitle(shift)]]}
                          description="停用後沒有啟用中的專屬班別，班表選單將**改用預設班別**。已排的班次不受影響。"
                          run={() => toggle(shift)} />
                      ) : (
                        <CardButton tone="danger" icon={<EyeOff size={18} aria-hidden="true" />} label="停用" shift={shift}
                          disabled={busy || lastDefault} describedBy={lastDefault ? lastDefaultId : undefined}
                          onClick={() => toggle(shift)} />
                      )}
                      <CardButton tone="neutral" icon={<ArrowUp size={18} aria-hidden="true" />} label="上移" shift={shift} move="up"
                        disabled={busy || index === 0} onClick={() => move(shift, "up")} />
                      <CardButton tone="neutral" icon={<ArrowDown size={18} aria-hidden="true" />} label="下移" shift={shift} move="down"
                        disabled={busy || index === active.length - 1} onClick={() => move(shift, "down")} />
                    </ShiftCard>
                  </li>
                )
              })}
            </ul>
          ) : <p className={styles.empty}>{unit ? "此單位目前沒有啟用中的專屬班別，班表選單使用預設班別。" : "目前沒有啟用中的預設班別。"}</p>}
          {!unit && active.length === 1 && <p id={lastDefaultId} className={styles.hint}>預設班別至少要保留一個啟用中的班別。</p>}
        </section>

        {duties.length > 0 && <section aria-labelledby="active-duty-title">
          <div className={styles.sectionHeader}>
            <h2 id="active-duty-title">啟用中的值班</h2>
            <span className={panel.count}>{duties.length}</span>
          </div>
          <ul className={styles.cards} role="list">{duties.map((shift, index) => <li key={shift.id} data-shift-id={shift.id}>
            <ShiftCard shift={shift}>
              <CardButton tone="neutral" icon={<Pencil size={18} aria-hidden="true" />} label="編輯" shift={shift}
                disabled={busy} onClick={() => openEditor(shift)} />
              <CardButton tone="danger" icon={<EyeOff size={18} aria-hidden="true" />} label="停用" shift={shift}
                disabled={busy} onClick={() => toggle(shift)} />
              {duties.length > 1 && <>
                <CardButton tone="neutral" icon={<ArrowUp size={18} aria-hidden="true" />} label="上移" shift={shift} move="up"
                  disabled={busy || index === 0} onClick={() => move(shift, "up")} />
                <CardButton tone="neutral" icon={<ArrowDown size={18} aria-hidden="true" />} label="下移" shift={shift} move="down"
                  disabled={busy || index === duties.length - 1} onClick={() => move(shift, "down")} />
              </>}
            </ShiftCard>
          </li>)}</ul>
        </section>}

        {inactive.length > 0 && (
          <Collapsible className={styles.inactive} open={inactiveOpen} onOpenChange={(open) => setInactiveOpen(open)}>
            <h2 className={styles.disclosureHeading}>
              <CollapsibleTrigger className={styles.disclosure}>
                <ChevronRight className={styles.disclosureIcon} size={20} aria-hidden="true" />
                <span>已停用（{inactive.length}）</span>
              </CollapsibleTrigger>
            </h2>
            <CollapsiblePanel hiddenUntilFound>
              <ul className={styles.cards} role="list">
                {inactive.map((shift) => (
                  <li key={shift.id} data-shift-id={shift.id}>
                    <ShiftCard shift={shift}>
                      <CardButton tone="neutral" icon={<Pencil size={18} aria-hidden="true" />} label="編輯" shift={shift}
                        disabled={busy} onClick={() => openEditor(shift)} />
                      {unit && !active.length && !shift.duty ? (
                        <Confirm tone="primary" icon={Eye} label="啟用" shift={shift} disabled={busy}
                          title="改用專屬班別" confirm="啟用並改用專屬班別"
                          facts={[["單位", scopeName], ["啟用", shiftTypeTitle(shift)]]}
                          description="啟用後**改用專屬班別**，班表選單只列出此單位啟用中的班別。若要沿用預設班別再調整，請改用「複製預設班別」。"
                          run={() => toggle(shift)} />
                      ) : (
                        <CardButton tone="primary" icon={<Eye size={18} aria-hidden="true" />} label="啟用" shift={shift}
                          disabled={busy} onClick={() => toggle(shift)} />
                      )}
                    </ShiftCard>
                  </li>
                ))}
              </ul>
            </CollapsiblePanel>
          </Collapsible>
        )}
      </div>

      <Dialog open={editor !== undefined} presentation="auto" dismissible={!dirty && !busy}
        onDismissAttempt={() => { if (!busy) setDismissMessage("有未儲存的變更。請儲存，或使用「放棄變更」。") }}
        onOpenChange={(open) => { if (!open && !busy) setEditor(undefined) }}>
        <DialogContent className={`${draft.dialog} ${draft.shiftDialog}`}
          finalFocus={() => (invoker.current?.isConnected ? invoker.current : null) ?? addButton.current}>
          <div className={`${draft.dialogStack} ${dialog.stack}`}>
            <header className={dialog.header}><div>
              <DialogTitle className={draft.dialogTitle}>{editor?.shift ? editor.shift.duty ? "編輯值班" : "編輯班別" : "新增班別"}</DialogTitle>
              <DialogDescription className={dialog.description}>
                {scopeName}{editor?.shift ? ` · 代號 ${editor.shift.code}（建立後不可修改）` : ""}
              </DialogDescription>
            </div></header>
            {editor && <ShiftTypeForm key={editor.key} shift={editor.shift} unitId={unitId}
              switchesToOwn={Boolean(unit) && !active.length && !editor.shift} saving={busy} dirty={dirty}
              dismissMessage={dismissMessage} markDirty={() => { setDirty(true); setDismissMessage("") }} save={saveEditor} />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function UnitSelect({ units, scope, disabled, change }: {
  units: ShiftTypeUnit[]
  scope: Scope
  disabled: boolean
  change(scope: Scope): void
}) {
  const items = [{ value: "default", label: "預設班別" }, ...units.map((unit) => ({ value: String(unit.id), label: unit.label }))]
  const selected = scope === "default" ? undefined : units.find((unit) => unit.id === scope)
  const hint = (unit?: ShiftTypeUnit) => !unit ? "未設定專屬班別的單位使用"
    : unit.mode === "own" ? `專屬班別 ${unit.activeCount} 個` : "使用預設班別"
  return (
    <Select items={items} value={String(scope)} presentation="auto" disabled={disabled} onValueChange={(next) => {
      if (next !== null) change(next === "default" ? "default" : Number(next))
    }}>
      <SelectLabel className={panel.label}>排班單位</SelectLabel>
      <SelectTrigger className={panel.trigger} title={selected?.label}>
        <SelectValue className={panel.triggerValue}>{() => selected?.name ?? "預設班別"}</SelectValue>
        <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => {
          const unit = units.find((candidate) => String(candidate.id) === item.value)
          return (
            <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
              <span className={styles.option}>
                <span className={panel.value}>{item.label}</span>
                <span className={styles.optionHint}>{hint(unit)}</span>
              </span>
              <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
            </SelectItem>
          )
        })}
      </SelectContent>
    </Select>
  )
}

function ShiftCard({ shift, children }: { shift: ShiftTypeSetting; children: ReactNode }) {
  const hours = rosterHours(shift.segments)
  return (
    <article className={styles.card} data-active={shift.active}>
      <header>
        <h3>{shift.duty && <span aria-hidden="true"><ShiftChip tone="duty">{dutyBadge(shift.name)}</ShiftChip> </span>}{shiftTypeTitle(shift)}</h3>
        <span className={styles.badge} data-active={shift.active}>{shift.active ? "啟用中" : "已停用"}</span>
      </header>
      <div className={styles.details}>
        <p>{shift.segments.map(rangeLabel).join("、")}{!shift.duty && `（${durationLabel(hours.work)}）`}</p>
        <p className={styles.meta}>
          {shift.duty ? "只計次數" : `加給 ${hours.allowance ? durationLabel(hours.allowance) : "無"}`} · {shift.usedDays ? `已用於 ${shift.usedDays} 天` : "尚未排用"}
        </p>
        {shift.note && <p className={styles.meta}>{shift.note}</p>}
      </div>
      <footer>{children}</footer>
    </article>
  )
}

function CardButton({ tone, icon, label, shift, move, disabled, describedBy, onClick }: {
  tone: "primary" | "neutral" | "danger"
  icon: ReactNode
  label: string
  shift: ShiftTypeSetting
  move?: "up" | "down"
  disabled: boolean
  describedBy?: string
  onClick(): void
}) {
  return (
    <Button className={buttons.basic} data-tone={tone} data-move={move} disabled={disabled} focusableWhenDisabled={Boolean(move || describedBy)}
      aria-describedby={describedBy} onClick={onClick}>
      {icon}<span>{label}<span className="sr-only">「{shiftTypeTitle(shift)}」</span></span>
    </Button>
  )
}

function Confirm({ tone, icon: Icon, label, shift, disabled, title, facts, description, confirm, run }: {
  tone: "primary" | "danger"
  icon: LucideIcon
  label: string
  shift?: ShiftTypeSetting
  disabled: boolean
  title: string
  facts: Fact[]
  /** Its key words are between **. */
  description: string
  confirm: string
  run(): void
}) {
  return (
    <AlertDialog onOpenChange={(open, details) => { if (!open && details.returnValue === "confirm") run() }}>
      <AlertDialogTrigger render={<Button />} className={buttons.basic} data-tone={tone} disabled={disabled}>
        <Icon size={18} aria-hidden="true" /><span>{label}{shift && <span className="sr-only">「{shiftTypeTitle(shift)}」</span>}</span>
      </AlertDialogTrigger>
      <AlertDialogContent className={styles.alert}>
        <ConfirmHead alert icon={Icon} message={{ tone: tone === "danger" ? "bad" : "ok", title, facts, text: <p><Emphasis text={description} /></p> }} />
        <div className={styles.alertActions}>
          <AlertDialogClose className={buttons.basic} data-tone="neutral"><X size={18} aria-hidden="true" /><span>取消</span></AlertDialogClose>
          <AlertDialogClose className={buttons.basic} data-tone={tone} value="confirm"><Icon size={18} aria-hidden="true" /><span>{confirm}</span></AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

type Errors = Partial<Record<ShiftTypeField | "form", string>>
type SegmentDraft = RosterSegment & { key: number }

const toDraft = ({ start, end }: ShiftTypeSegment, key: number): SegmentDraft => ({
  key, start: clockTime(start), end: clockTime(end), startNextDay: start >= dayMinutes, endNextDay: end >= dayMinutes,
})

function codeError(code: string) {
  if (!code) return "請輸入代號。"
  if (!rosterCodePattern.test(code)) return "代號須以英文大寫開頭，只能使用大寫英文、數字、「:」與「-」，最多 12 字元。"
}

const nameError = (name: string) => name.trim() ? undefined : "請輸入名稱。"

function ShiftTypeForm({ shift, unitId, switchesToOwn, saving, dirty, dismissMessage, markDirty, save }: {
  shift?: ShiftTypeSetting
  unitId: number | null
  switchesToOwn: boolean
  saving: boolean
  dirty: boolean
  dismissMessage: string
  markDirty(): void
  save(request: ShiftTypeRequest, title: string): Promise<ShiftTypeError | undefined>
}) {
  const [code, setCode] = useState("")
  const [name, setName] = useState(shift?.name ?? "")
  const [note, setNote] = useState(shift?.note ?? "")
  const [segments, setSegments] = useState<SegmentDraft[]>(() =>
    shift ? shift.segments.map(toDraft) : [{ key: 0, ...blankSegment }])
  const [duty, setDuty] = useState(shift?.duty ?? false)
  const [dutyTime, setDutyTime] = useState<{ start?: number; end?: number }>(shift?.duty ? shift.segments[0] : {})
  const [errors, setErrors] = useState<Errors>({})
  const [attempted, setAttempted] = useState(false)
  const [focusRequest, setFocusRequest] = useState(0)
  const fields = useRef<HTMLDivElement>(null)
  const edited = useRef({ code: false, name: false })
  const formErrorRef = useRef<HTMLParagraphElement>(null)
  const timeErrorId = useId()
  const { start: dutyStart, end: dutyEnd } = dutyTime
  const issue = !duty ? rosterSegmentIssue(segments) : dutyStart === undefined || dutyEnd === undefined
    ? { invalid: new Set<number>(), message: "請選擇開始和結束時間。" } : undefined
  const shownIssue = attempted ? issue : undefined
  const timeMessage = shownIssue?.message ?? errors.segments
  const firstInvalid = shownIssue?.invalid.size ? Math.min(...shownIssue.invalid) : undefined
  const totals = issue || duty ? undefined : rosterHours(segmentRanges(segments))

  useEffect(() => {
    if (!focusRequest) return
    // Field applies aria-invalid after it commits, so look for the first invalid control on the next frame.
    const frame = requestAnimationFrame(() => {
      const target = fields.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? formErrorRef.current
      target?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequest])

  function edit() {
    markDirty()
    setErrors((current) => current.form ? { ...current, form: undefined } : current)
  }

  function changeSegments(next: (items: SegmentDraft[]) => SegmentDraft[]) {
    edit()
    setErrors((current) => ({ ...current, segments: undefined }))
    setSegments(next)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const found: Errors = { code: shift ? undefined : codeError(code), name: nameError(name) }
    setAttempted(true)
    if (found.code || found.name || issue) {
      setErrors(found)
      setFocusRequest((count) => count + 1)
      return
    }
    const ranges = duty ? [{ start: dutyStart!, end: dutyEnd! }] : segmentRanges(segments)
    const details = { name: name.trim(), note: note.trim() || null, starts: ranges.map((range) => range.start),
      ends: ranges.map((range) => range.end) }
    const request: ShiftTypeRequest = shift
      ? { action: "update", id: shift.id, revision: shift.revision, ...details }
      : { action: "create", unitId, code, ...details, ...duty && { duty: true } }
    const problem = await save(request, shiftTypeTitle({ code: shift?.code ?? code, name: details.name }))
    if (problem) {
      setErrors(problem.field ? { [problem.field]: problem.error } : { form: problem.error })
      setFocusRequest((count) => count + 1)
    }
  }

  return (
    <form className={draft.form} method="post" action="/api/admin/shift-types" onSubmit={submit} noValidate aria-busy={saving}>
      <div className={`${draft.fields} ${dialog.fields} ${styles.fields}`} ref={fields} inert={saving}>
        {errors.form && <Notice ref={formErrorRef} tabIndex={-1} tone="error" role="alert" text={errors.form} />}
        {!shift && unitId !== null && <RadioGroup className={dialog.areas} value={duty ? "duty" : "shift"} aria-label="種類" onValueChange={(next) => {
          edit()
          setAttempted(false)
          setErrors({})
          setDuty(next === "duty")
          // The name most 值班 go by, unless one was typed.
          if (!edited.current.name) setName(next === "duty" ? "值班" : "")
        }}>
          <label className={dialog.area}><Radio value="shift"><RadioIndicator /></Radio><span>一般班別</span></label>
          <label className={dialog.area}><Radio value="duty"><RadioIndicator /></Radio>
            <span aria-hidden="true"><ShiftChip tone="duty">值</ShiftChip></span><span>值班 <span className={styles.kindNote}>只計次數</span></span></label>
        </RadioGroup>}
        {switchesToOwn && !duty && <p className={styles.callout}>
          新增後，此單位改用專屬班別，班表選單只列出此單位的班別。若要沿用預設班別再調整，請取消並使用「複製預設班別」。
        </p>}
        <div className={styles.pair}>
        {!shift && (
          <Field name="code" invalid={errors.code ? true : undefined} className={styles.field}>
            <FieldLabel className={panel.label}>代號<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
            <Input className={draft.note} value={code} required maxLength={12} autoFocus autoComplete="off" autoCapitalize="characters"
              placeholder={`例如 ${duty ? "DUTY" : "A 或 N2"}，建立後不可修改`} spellCheck={false} onValueChange={(value) => {
                const next = value.toUpperCase()
                edited.current.code = true
                edit()
                setCode(next)
                // The code's rules show as it is typed, since no line below the field spells them out.
                setErrors((current) => ({ ...current, code: codeError(next) }))
              }}
              onBlur={() => { if (edited.current.code) setErrors((current) => ({ ...current, code: codeError(code) })) }} />
            {errors.code && <FieldError match className={styles.error}><ErrorMark />{errors.code}</FieldError>}
          </Field>
        )}
        <Field name="name" invalid={errors.name ? true : undefined} className={styles.field}>
          <FieldLabel className={panel.label}>名稱<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Input className={draft.note} value={name} required maxLength={shiftNameLimit} autoFocus={Boolean(shift)} autoComplete="off"
            placeholder={`最多 ${shiftNameLimit} 字`}
            onValueChange={(value) => {
              edited.current.name = true
              edit()
              setName(value)
              if (errors.name) setErrors((current) => ({ ...current, name: nameError(value) }))
            }}
            onBlur={() => { if (edited.current.name) setErrors((current) => ({ ...current, name: nameError(name) })) }} />
          {errors.name && <FieldError match className={styles.error}><ErrorMark />{errors.name}</FieldError>}
        </Field>
        </div>

        {duty && <section className={dialog.panel} data-time-invalid={timeMessage ? true : undefined} aria-labelledby={`${timeErrorId}-title`}>
          <h3 className={dialog.panelTitle} id={`${timeErrorId}-title`}>時段</h3>
          <div className={dialog.panelBody}>
            {timeMessage && <TimeError id={timeErrorId} message={timeMessage} />}
            <div className={styles.pair}>
              <MomentSelect label="開始時間" name="start" value={dutyStart} times={dutyMinutes(dutyStart)}
                issueId={timeMessage && (dutyStart === undefined || errors.segments) ? timeErrorId : undefined} change={(start) => {
                  edit()
                  setErrors((current) => ({ ...current, segments: undefined }))
                  setDutyTime({ start, end: dutyEnd !== undefined && dutyEnd > start ? dutyEnd : undefined })
                }} />
              <MomentSelect label="結束時間" name="end" value={dutyEnd} times={dutyMinutes(dutyEnd, dutyStart)}
                issueId={timeMessage && (dutyEnd === undefined || errors.segments) ? timeErrorId : undefined} change={(end) => {
                  edit()
                  setErrors((current) => ({ ...current, segments: undefined }))
                  setDutyTime({ start: dutyStart, end })
                }} />
            </div>
          </div>
        </section>}
        {!duty && <><div className={draft.shiftTiming} data-time-invalid={errors.segments ? true : undefined}>
          <h3 className={draft.sectionHeading}>工作時段</h3>
          <p className={draft.shiftHelp}>24 小時制，分鐘以 10 分鐘為單位，最多 {shiftSegmentLimit} 段，可排到次日。</p>
          {timeMessage && firstInvalid === undefined && <TimeError id={timeErrorId} message={timeMessage} />}
          {segments.map((segment, index) => {
            const invalid = shownIssue?.invalid.has(index) || Boolean(errors.segments)
            const description = invalid ? timeErrorId : undefined
            return (
              <Fragment key={segment.key}>
                {index === firstInvalid && timeMessage && <TimeError id={timeErrorId} message={timeMessage} />}
                <fieldset className={draft.segment} data-time-invalid={invalid || undefined} aria-describedby={description}>
                  <legend>第 {index + 1} 段</legend>
                  <TimeFields kind="start" index={index} segment={segment} issueId={description}
                    change={(value) => changeSegments((items) => items.map((item) => item.key === segment.key ? { ...item, ...value } : item))} />
                  <TimeFields kind="end" index={index} segment={segment} issueId={description}
                    change={(value) => changeSegments((items) => items.map((item) => item.key === segment.key ? { ...item, ...value } : item))} />
                  {segments.length > 1 && <Button type="button" className={buttons.basic} data-tone="danger"
                    onClick={() => changeSegments((items) => items.filter((item) => item.key !== segment.key))}>
                    <Trash2 size={18} aria-hidden="true" /><span>移除第 {index + 1} 段</span>
                  </Button>}
                </fieldset>
              </Fragment>
            )
          })}
          {segments.length < shiftSegmentLimit && <Button type="button" className={buttons.basic} data-tone="neutral"
            onClick={() => changeSegments((items) => [...items, { key: items[items.length - 1].key + 1, ...blankSegment }])}>
            <Plus size={18} aria-hidden="true" /><span>新增時段</span>
          </Button>}
        </div>

        <div className={draft.shiftMetrics}>
          <div className={draft.savedShift}>
            <strong>工作時數</strong>
            <output aria-label="工作時數">{totals ? durationLabel(totals.work) : "—"}</output>
          </div>
          <div className={draft.savedShift}>
            <strong>加給時數</strong>
            <output aria-label="加給時數">{totals ? durationLabel(totals.allowance) : "—"}</output>
          </div>
        </div>
        <p className={draft.shiftHelp}>{rosterAllowanceNote}</p></>}

        <Field name="note" invalid={errors.note ? true : undefined} className={styles.field}>
          <FieldLabel className={panel.label}>備註</FieldLabel>
          <Textarea className={`${draft.note} ${styles.textarea}`} value={note} maxLength={shiftNoteLimit} rows={2} autoResize
            placeholder={duty ? `選填，最多 ${shiftNoteLimit} 字` : `顯示在班別選單下方，最多 ${shiftNoteLimit} 字`}
            onValueChange={(value) => {
              edit()
              setNote(value)
              if (errors.note) setErrors((current) => ({ ...current, note: undefined }))
            }} />
          {errors.note && <FieldError match className={styles.error}><ErrorMark />{errors.note}</FieldError>}
        </Field>
        {dismissMessage && <Notice tone="error" role="alert" text={dismissMessage} />}
      </div>
      <div className={styles.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
          <Save size={18} aria-hidden="true" /><span>儲存班別</span>
        </Button>
      </div>
    </form>
  )
}

/** One time of a 值班 as a single choice: 08:00, or 次日 08:00. */
function MomentSelect({ label, name, value, times, issueId, change }: {
  label: string
  name: string
  value: number | undefined
  times: number[]
  issueId: string | undefined
  change(minute: number): void
}) {
  const items = times.map((minute) => ({ value: String(minute), label: `${minute >= dayMinutes ? "次日 " : ""}${clockTime(minute)}` }))
  return (
    <div className={styles.field}>
      <Select items={items} name={name} value={value === undefined ? null : String(value)} placeholder="請選擇" presentation="auto" required
        onValueChange={(next) => { if (next !== null) change(Number(next)) }}>
        <SelectLabel className={panel.label}>{label}<span className="required-mark" aria-hidden="true">*</span></SelectLabel>
        <SelectTrigger className={panel.trigger} aria-invalid={Boolean(issueId)} aria-describedby={issueId}>
          <SelectValue className={panel.triggerValue} /><ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
        <SelectContent className={panel.options} sideOffset={4} collisionPadding={12}>
          {items.map((item) => <SelectItem key={item.value} value={item.value} className={panel.option}>
            {item.label}<SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )
}

function TimeError({ id, message }: { id: string; message: string }) {
  return <p id={id} className={draft.timeError}><ErrorMark />{message}</p>
}

function ErrorMark() {
  return <><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span></>
}
