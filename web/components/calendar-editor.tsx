"use client"

import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react"
import { Button } from "@ui-sdk/react/button"
import { DateInput } from "@ui-sdk/react/date-input"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { CalendarPlus, Check, ChevronDown, CircleAlert, Save, Trash2, X } from "lucide-react"
import { calendarDateLabel, calendarFirstYear, calendarLastYear, dateRangeLabel, holidayFieldErrors, holidayTheme,
  holidayTitleLimit, isCalendarField, trimText, yearStats, type CalendarEntry, type CalendarError, type CalendarHoliday,
  type CalendarOverview, type CalendarRequest, type CalendarResult, type EntryInput } from "../lib/hospital-calendar"
import { nationalHolidays } from "../lib/national-holidays"
import { HolidayIcon } from "./calendar-art"
import { AnnouncementForm, EventForm, type AnnouncementValues, type EventValues } from "./calendar-entry-form"
import { LoadingFeedback } from "./loading-state"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./hospital-calendar.module.css"

export type EditorView =
  | { kind: "holiday"; holiday?: CalendarHoliday; date: string }
  | { kind: "event" | "announcement"; entry?: CalendarEntry; date: string }
  | { kind: "delete"; holiday: CalendarHoliday }
  | { kind: "deleteEntry"; entry: CalendarEntry }
  | { kind: "import" }
  | { kind: "hours"; year: number }
  | { kind: "done"; title: string; text: string }

const unavailable: CalendarError = { status: 503, error: "無法確認行事曆是否已儲存，請重新載入查看目前內容後再試。" }

export async function postCalendar(body: CalendarRequest): Promise<CalendarResult> {
  try {
    const response = await fetch("/api/calendar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const result: CalendarOverview | { error?: unknown; field?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") {
      const field = isCalendarField(result.field) ? result.field : undefined
      return { status: response.status, error: result.error, ...(field && { field }) }
    }
    return response.ok ? result as CalendarOverview : unavailable
  } catch {
    return unavailable
  }
}

const yearOf = (overview: CalendarOverview) => Number(overview.month.slice(0, 4))

const entryNames = { event: "活動", announcement: "公告" } as const

/** The calendar's dialogs: the three forms, delete confirmation, holiday import, the year's hours and each result. */
export function CalendarEditor({ overview, open, view, show, close, finalFocus, onChange }: {
  overview: CalendarOverview
  open: boolean
  view?: EditorView
  show(view: EditorView): void
  close(): void
  finalFocus(): HTMLElement | null
  onChange(next: CalendarOverview, date?: string): void
}) {
  const [pending, setPending] = useState<string>()
  const busy = pending !== undefined
  const safeAction = useRef<HTMLButtonElement>(null)
  const titleField = useRef<HTMLInputElement>(null)

  /** Sends a change; a stale or vanished item reloads the month so the page shows what is there now. */
  async function submit(request: CalendarRequest, message: string): Promise<CalendarResult> {
    setPending(message)
    let result = await postCalendar(request)
    if ("error" in result && (result.status === 404 || result.status === 409)) {
      const fresh = await postCalendar({ action: "read", month: overview.month })
      if (!("error" in fresh)) onChange(fresh)
    }
    setPending(undefined)
    if (!("error" in result)) onChange(result, request.action === "save" ? request.entry.startDate : undefined)
    return result
  }

  /** Saves an event or announcement, then shows what was saved. */
  async function saveEntry(entry: CalendarEntry | undefined, values: EventValues | AnnouncementValues) {
    const name = entryNames[values.kind]
    const result = await submit({
      action: "save", month: overview.month,
      entry: { ...values, id: entry?.id ?? null, revision: entry?.revision ?? null } as EntryInput,
    }, `正在儲存${name}…`)
    if ("error" in result) return result
    const range = dateRangeLabel(values.startDate, values.endDate)
    show({ kind: "done", title: `已儲存${name}`,
      text: `「${values.title}」已儲存，${values.kind === "announcement" ? "公告期間" : "日期"} ${range}。` })
  }

  return (
    <>
      <LoadingFeedback message={pending} />
      <Dialog open={open} presentation="auto" dismissible={!busy} onOpenChange={(next) => { if (!next && !busy) close() }}>
        <DialogContent className={`${draft.dialog} ${view?.kind === "hours" ? styles.wideDialog : ""}`}
          initialFocus={view?.kind === "delete" || view?.kind === "deleteEntry" ? () => safeAction.current
            : view?.kind === "holiday" && !view.holiday ? () => titleField.current
              : (view?.kind === "event" || view?.kind === "announcement") && !view.entry ? () => titleField.current
                : undefined} finalFocus={finalFocus}>
          <div className={`${draft.dialogStack} ${styles.dialogStack}`}>
            {view?.kind === "done" && <DoneView title={view.title} text={view.text} />}
            {view?.kind === "hours" && <HoursView overview={overview} year={view.year} />}
            {view?.kind === "holiday" && <HolidayForm key={view.holiday?.id ?? `new-${view.date}`} overview={overview}
              holiday={view.holiday} date={view.date} saving={busy} titleField={titleField} submit={async (title, startDate) => {
                const result = await submit({
                  action: "save", month: overview.month,
                  entry: { id: view.holiday?.id ?? null, revision: view.holiday?.revision ?? null, kind: "holiday", title, startDate },
                }, "正在儲存節日…")
                if ("error" in result) return result
                show({ kind: "done", title: "已儲存節日", text: `${calendarDateLabel(startDate)}已設為「${title}」。` })
              }} />}
            {view?.kind === "event" && <EventForm key={view.entry?.id ?? `new-${view.date}`} entry={view.entry}
              date={view.date} saving={busy} titleField={titleField} submit={(values) => saveEntry(view.entry, values)} />}
            {view?.kind === "announcement" && <AnnouncementForm key={view.entry?.id ?? `new-${view.date}`} entry={view.entry}
              date={view.date} saving={busy} titleField={titleField} submit={(values) => saveEntry(view.entry, values)} />}
            {view?.kind === "deleteEntry" && <DeleteForm title={`刪除${entryNames[view.entry.kind]}`}
              text={view.entry.kind === "event"
                ? `刪除活動「${view.entry.title}」（${dateRangeLabel(view.entry.startDate, view.entry.endDate)}）後，行事曆不再顯示。異動紀錄會保留。`
                : `刪除公告「${view.entry.title}」（公告期間 ${dateRangeLabel(view.entry.startDate, view.entry.endDate)}）後，行事曆與首頁不再顯示。異動紀錄會保留。`}
              saving={busy} safeAction={safeAction} submit={async () => {
                const { entry } = view
                const result = await submit({
                  action: "delete", month: overview.month, id: entry.id, revision: entry.revision ?? 0,
                }, `正在刪除${entryNames[entry.kind]}…`)
                if ("error" in result) return result
                show({ kind: "done", title: `已刪除${entryNames[entry.kind]}`,
                  text: `「${entry.title}」已從行事曆${entry.kind === "announcement" ? "與首頁" : ""}移除。` })
              }} />}
            {view?.kind === "delete" && <DeleteForm title="刪除節日"
              text={`刪除 ${calendarDateLabel(view.holiday.date)}的「${view.holiday.title}」後，這天不再列為節日，當月放假天數與工時會重新計算。異動紀錄會保留。`}
              saving={busy} safeAction={safeAction} submit={async () => {
                const result = await submit({
                  action: "delete", month: overview.month, id: view.holiday.id, revision: view.holiday.revision ?? 0,
                }, "正在刪除節日…")
                if ("error" in result) return result
                show({ kind: "done", title: "已刪除節日", text: `${calendarDateLabel(view.holiday.date)}不再列為「${view.holiday.title}」。` })
              }} />}
            {view?.kind === "import" && <ImportForm overview={overview} saving={busy} submit={async (year) => {
              const result = await submit({ action: "importHolidays", month: overview.month, year }, "正在帶入國定假日…")
              if ("error" in result) return result
              const { added = 0, skipped = 0 } = result.result ?? {}
              show({ kind: "done", title: "已帶入國定假日", text: `${year} 年新增 ${added} 天節日${skipped ? `，略過 ${skipped} 天已有節日的日期` : ""}。` })
            }} />}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function DoneView({ title, text }: { title: string; text: string }) {
  const close = useRef<HTMLButtonElement>(null)
  const message = useId()
  // The form that had focus is gone; move focus to the way out, which also reads the result.
  useEffect(() => { close.current?.focus() }, [])
  return <>
    <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
    <DialogDescription id={message} className={`${draft.description} ${styles.result}`}>{text}</DialogDescription>
    <div className={`${shared.formActions} ${styles.actions}`}>
      <DialogClose ref={close} render={<Button />} className={buttons.basic} data-tone="primary" aria-describedby={message}>
        <Check size={18} aria-hidden="true" /><span>完成</span>
      </DialogClose>
    </div>
  </>
}

function HoursView({ overview, year }: { overview: CalendarOverview; year: number }) {
  const { months, total } = yearStats(year, overview.holidays.map((holiday) => holiday.date))
  return <>
    <DialogTitle className={draft.dialogTitle}>{year} 年全年工時</DialogTitle>
    <div className={styles.hoursBody}>
      <div className={styles.tableScroll}>
        <table className={styles.hoursTable}>
          <caption className="sr-only">{year} 年各月放假天數與工時</caption>
          <thead>
            <tr><th scope="col">月份</th><th scope="col">節日</th><th scope="col">例假</th><th scope="col">休假</th>
              <th scope="col">放假</th><th scope="col">工時</th></tr>
          </thead>
          <tbody>
            {months.map((item) => (
              <tr key={item.month} aria-current={item.month === overview.month ? "true" : undefined}>
                <th scope="row">{Number(item.month.slice(5))} 月</th>
                <td>{item.holidays}</td><td>{item.sundays}</td><td>{item.saturdays}</td>
                <td>{item.off}</td><td>{item.hours.toLocaleString("zh-TW")}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><th scope="row">合計</th><td>{total.holidays}</td><td>{total.sundays}</td><td>{total.saturdays}</td>
              <td>{total.off}</td><td>{total.hours.toLocaleString("zh-TW")}</td></tr>
          </tfoot>
        </table>
      </div>
      <p className={styles.formula}>
        工時＝（當月天數－節日－例假－休假）× 8 小時。例假為週日、休假為週六；節日落在週末仍另計一天，不另補假。
        {!overview.holidays.length && ` ${year} 年尚未登錄節日，目前只扣除週末。`}
      </p>
    </div>
    <div className={`${shared.formActions} ${styles.actions}`}>
      <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
        <X size={18} aria-hidden="true" /><span>關閉</span>
      </DialogClose>
    </div>
  </>
}

function FormError({ text, ref }: { text?: string; ref: RefObject<HTMLParagraphElement | null> }) {
  return text ? <p ref={ref} tabIndex={-1} className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{text}</p> : null
}

type HolidayErrors = { title?: string; startDate?: string; form?: string }

function HolidayForm({ overview, holiday, date, saving, titleField, submit }: {
  overview: CalendarOverview
  holiday?: CalendarHoliday
  date: string
  saving: boolean
  titleField: RefObject<HTMLInputElement | null>
  submit(title: string, startDate: string): Promise<CalendarError | undefined>
}) {
  const [title, setTitle] = useState(holiday?.title ?? "")
  const [startDate, setStartDate] = useState<string | null>(holiday?.date ?? date)
  const [touched, setTouched] = useState<{ title?: boolean; startDate?: boolean }>({})
  const [server, setServer] = useState<HolidayErrors>({})
  const dateField = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const [focusRequest, setFocusRequest] = useState(0)

  // A holiday already on the chosen day is caught while typing when the day is in the year on screen.
  const taken = overview.holidays.find((item) => item.date === startDate && item.id !== holiday?.id)
  const local: HolidayErrors = holidayFieldErrors({ title, startDate: startDate ?? "" })
  if (!local.startDate && taken) local.startDate = `這天已有節日「${taken.title}」。`
  const shown: HolidayErrors = {
    title: server.title ?? (touched.title ? local.title : undefined),
    startDate: server.startDate ?? (touched.startDate ? local.startDate : undefined),
    form: server.form,
  }

  useEffect(() => {
    if (!focusRequest) return
    if (shown.form) formError.current?.focus()
    else if (shown.startDate) dateField.current?.querySelector<HTMLElement>("[data-slot='date-input-segment']")?.focus()
    else if (shown.title) titleField.current?.focus()
  }, [focusRequest]) // eslint-disable-line react-hooks/exhaustive-deps

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setTouched({ title: true, startDate: true })
    if (local.title || local.startDate || !startDate) {
      setFocusRequest((count) => count + 1)
      return
    }
    const problem = await submit(trimText(title), startDate)
    if (problem) {
      setServer(problem.field ? { [problem.field]: problem.error } : { form: problem.error })
      setFocusRequest((count) => count + 1)
    }
  }

  return <>
    <DialogTitle className={draft.dialogTitle}>{holiday ? "編輯節日" : "新增節日"}</DialogTitle>
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/calendar" onSubmit={send} noValidate aria-busy={saving}>
      <div className={`${draft.fields} ${shared.fields} ${styles.fields}`} inert={saving}>
        <FormError text={shown.form} ref={formError} />
        <Field name="startDate" invalid={shown.startDate ? true : undefined} className={shared.field}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTouched((now) => ({ ...now, startDate: true }))
          }}>
          <FieldLabel className={panel.label}>日期<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <DateInput ref={dateField} className={`${draft.note} ${styles.date}`} locale="zh-TW" value={startDate} required
            min={`${calendarFirstYear}-01-01`} max={`${calendarLastYear}-12-31`} onValueChange={(value) => {
              setStartDate(value)
              setServer({})
              if (value) setTouched((now) => ({ ...now, startDate: true }))
            }} />
          {shown.startDate && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown.startDate}</FieldError>}
        </Field>
        <Field name="title" invalid={shown.title ? true : undefined} className={shared.field}>
          <FieldLabel className={panel.label}>名稱<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Input ref={titleField} className={`${draft.note} ${styles.input}`} value={title} required maxLength={holidayTitleLimit}
            placeholder={`最多 ${holidayTitleLimit} 字`} enterKeyHint="done"
            onBlur={() => setTouched((now) => ({ ...now, title: true }))}
            onValueChange={(value) => {
              setTitle(value)
              setServer({})
              if (value.trim()) setTouched((now) => ({ ...now, title: true }))
            }} />
          {shown.title && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown.title}</FieldError>}
        </Field>
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
          <Save size={18} aria-hidden="true" /><span>儲存</span>
        </Button>
      </div>
    </form>
  </>
}

function DeleteForm({ title, text, saving, safeAction, submit }: {
  title: string
  text: string
  saving: boolean
  safeAction: RefObject<HTMLButtonElement | null>
  submit(): Promise<CalendarError | undefined>
}) {
  const [error, setError] = useState<string>()
  const formError = useRef<HTMLParagraphElement>(null)

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const problem = await submit()
    if (problem) {
      setError(problem.error)
      requestAnimationFrame(() => formError.current?.focus())
    }
  }

  return <>
    <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
    <DialogDescription className={draft.description}>{text}</DialogDescription>
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/calendar" onSubmit={send} aria-busy={saving}>
      <div className={styles.fields}><FormError text={error} ref={formError} /></div>
      <div className={shared.formActions}>
        <DialogClose ref={safeAction} render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral"
          disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="danger" type="submit" disabled={saving || Boolean(error)} focusableWhenDisabled>
          <Trash2 size={18} aria-hidden="true" /><span>確認刪除</span>
        </Button>
      </div>
    </form>
  </>
}

type Preview = { status: "loading" } | { status: "error"; error: string } | { status: "ready"; holidays: CalendarHoliday[] }

function ImportForm({ overview, saving, submit }: {
  overview: CalendarOverview
  saving: boolean
  submit(year: number): Promise<CalendarError | undefined>
}) {
  const shownYear = yearOf(overview)
  const [year, setYear] = useState(() => Math.min(Number(overview.today.slice(0, 4)) + 1, calendarLastYear))
  const [loaded, setLoaded] = useState<{ year: number; preview: Preview }>()
  const [error, setError] = useState<string>()
  const formError = useRef<HTMLParagraphElement>(null)
  const preview: Preview = year === shownYear ? { status: "ready", holidays: overview.holidays }
    : loaded?.year === year ? loaded.preview : { status: "loading" }

  useEffect(() => {
    if (year === shownYear) return
    let current = true
    void postCalendar({ action: "read", month: `${year}-01` }).then((result) => {
      if (!current) return
      setLoaded({ year, preview: "error" in result
        ? { status: "error", error: "暫時無法讀取該年已有的節日，請稍後再試。" } : { status: "ready", holidays: result.holidays } })
    })
    return () => { current = false }
  }, [year, shownYear])

  const existing = preview.status === "ready" ? new Map(preview.holidays.map((item) => [item.date, item.title])) : undefined
  const items = nationalHolidays(year)
  const added = existing ? items.filter((item) => !existing.has(item.date)).length : 0
  const years = Array.from({ length: calendarLastYear - calendarFirstYear + 1 }, (_, index) => {
    const value = String(calendarFirstYear + index)
    return { value, label: `${value} 年` }
  })

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const problem = await submit(year)
    if (problem) {
      setError(problem.error)
      requestAnimationFrame(() => formError.current?.focus())
    }
  }

  return <>
    <DialogTitle className={draft.dialogTitle}>帶入國定假日</DialogTitle>
    <DialogDescription className={draft.description}>
      依「紀念日及節日實施條例」預填所選年份的放假日，已有節日的日期保留原名稱。帶入後仍可逐筆編輯或刪除。
    </DialogDescription>
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/calendar" onSubmit={send} aria-busy={saving}>
      <div className={`${draft.fields} ${styles.fields}`} inert={saving}>
        <FormError text={error} ref={formError} />
        <Select items={years} value={String(year)} presentation="auto" onValueChange={(next) => {
          if (next !== null) {
            setYear(Number(next))
            setError(undefined)
          }
        }}>
          <div className={styles.yearRow}>
            <SelectLabel className={panel.label}>年份</SelectLabel>
            <SelectTrigger className={`${panel.trigger} ${styles.yearTrigger}`}>
              <SelectValue className={panel.triggerValue}>{() => `${year} 年`}</SelectValue>
              <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
            </SelectTrigger>
          </div>
          <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
            {years.map((item) => (
              <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
                <span className={panel.value}>{item.label}</span>
                <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {preview.status === "loading" && <p className={styles.previewNote} role="status">正在讀取 {year} 年已有的節日…</p>}
        {preview.status === "error" && <p className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{preview.error}</p>}
        {existing && <>
          <p className={styles.previewNote} role="status">
            將新增 {added} 天{items.length - added ? `，略過 ${items.length - added} 天` : ""}。
          </p>
          <ul className={styles.previewList} aria-label={`${year} 年國定假日`}>
            {items.map((item) => {
              const kept = existing.get(item.date)
              return (
                <li key={item.date} data-skip={kept ? "true" : undefined}>
                  <HolidayIcon className={styles.previewIcon} theme={holidayTheme(item.title)} size={20} />
                  <span className={styles.previewDate}>{calendarDateLabel(item.date)}</span>
                  <span className={styles.previewTitle}>{item.title}</span>
                  <span className={styles.previewState}>{kept ? `略過，已有「${kept}」` : "將新增"}</span>
                </li>
              )
            })}
          </ul>
        </>}
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving || !existing || added === 0}
          focusableWhenDisabled>
          <CalendarPlus size={18} aria-hidden="true" /><span>確認帶入</span>
        </Button>
      </div>
    </form>
  </>
}
