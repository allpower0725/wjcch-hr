"use client"

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react"
import { Button } from "@ui-sdk/react/button"
import { DateInput } from "@ui-sdk/react/date-input"
import { DialogClose, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { CircleAlert, Save, X } from "lucide-react"
import { announcementFieldErrors, calendarFirstYear, calendarHours, calendarLastYear, calendarMinutes, contentLimit,
  entryTitleLimit, eventFieldErrors, locationLimit, trimText, validCalendarTime, type AnnouncementInput, type CalendarEntry,
  type CalendarError, type CalendarField, type EventInput, type FieldErrors } from "../lib/hospital-calendar"
import { TimePart } from "./shift-segment-fields"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./hospital-calendar.module.css"

export type EventValues = Omit<EventInput, "id" | "revision">
export type AnnouncementValues = Omit<AnnouncementInput, "id" | "revision">

type Errors = FieldErrors & { form?: string }
const fieldOrder: CalendarField[] = ["title", "startDate", "endDate", "startTime", "endTime", "location", "content"]
const star = <span className="required-mark" aria-hidden="true">*</span>

/**
 * What the event and announcement forms share: a field shows its live check once touched, the server's answer
 * replaces it until the next change, and a refused save moves focus to the first problem.
 */
function useEntryForm(local: FieldErrors) {
  const [touched, setTouched] = useState<Partial<Record<CalendarField, boolean>>>({})
  const [server, setServer] = useState<Errors>({})
  const [focusRequest, setFocusRequest] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const shown: Errors = { form: server.form }
  for (const field of fieldOrder) {
    const text = server[field] ?? (touched[field] ? local[field] : undefined)
    if (text) shown[field] = text
  }

  useEffect(() => {
    if (!focusRequest) return
    if (shown.form) {
      formError.current?.focus()
      return
    }
    const first = fieldOrder.find((field) => shown[field])
    root.current?.querySelector<HTMLElement>(`[data-entry-field="${first}"] :is([data-slot='date-input-segment'], input, textarea, button)`)
      ?.focus()
  }, [focusRequest]) // eslint-disable-line react-hooks/exhaustive-deps

  return {
    shown,
    root,
    formError,
    touch(field: CalendarField) {
      setTouched((now) => now[field] ? now : { ...now, [field]: true })
    },
    changed() {
      setServer((now) => Object.keys(now).length ? {} : now)
    },
    async send(event: FormEvent<HTMLFormElement>, save: () => Promise<CalendarError | undefined>) {
      event.preventDefault()
      setTouched(Object.fromEntries(fieldOrder.map((field) => [field, true])))
      if (Object.keys(local).length) {
        setFocusRequest((count) => count + 1)
        return
      }
      const problem = await save()
      if (problem) {
        setServer(problem.field ? { [problem.field]: problem.error } : { form: problem.error })
        setFocusRequest((count) => count + 1)
      }
    },
  }
}

type Form = ReturnType<typeof useEntryForm>

function FormError({ text, ref }: { text?: string; ref: RefObject<HTMLParagraphElement | null> }) {
  return text ? <p ref={ref} tabIndex={-1} className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{text}</p> : null
}

function ErrorText({ text }: { text?: string }) {
  return text ? <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{text}</FieldError> : null
}

function TextField({ form, name, label, mandatory, value, limit, inputRef, onChange }: {
  form: Form
  name: "title" | "location"
  label: string
  mandatory?: boolean
  value: string
  limit: number
  inputRef?: RefObject<HTMLInputElement | null>
  onChange(value: string): void
}) {
  return (
    <Field name={name} invalid={form.shown[name] ? true : undefined} className={shared.field} data-entry-field={name}>
      <FieldLabel className={panel.label}>{label}{mandatory && star}</FieldLabel>
      <Input ref={inputRef} className={`${draft.note} ${styles.input}`} value={value} required={mandatory} maxLength={limit}
        placeholder={`最多 ${limit} 字`} onBlur={() => form.touch(name)} onValueChange={(next) => {
          onChange(next)
          form.changed()
          if (next.trim()) form.touch(name)
        }} />
      <ErrorText text={form.shown[name]} />
    </Field>
  )
}

function ContentField({ form, label, mandatory, value, onChange }: {
  form: Form
  label: string
  mandatory?: boolean
  value: string
  onChange(value: string): void
}) {
  return (
    <Field name="content" invalid={form.shown.content ? true : undefined} className={shared.field} data-entry-field="content">
      <FieldLabel className={panel.label}>{label}{mandatory && star}</FieldLabel>
      <Textarea className={`${draft.note} ${shared.textarea} ${styles.textarea}`} value={value} required={mandatory} rows={3}
        autoResize maxLength={contentLimit} placeholder={`最多 ${contentLimit} 字`} onBlur={() => form.touch("content")}
        onValueChange={(next) => {
          onChange(next)
          form.changed()
        }} />
      <ErrorText text={form.shown.content} />
    </Field>
  )
}

function DateField({ form, name, label, value, onChange }: {
  form: Form
  name: "startDate" | "endDate"
  label: string
  value: string | null
  onChange(value: string | null): void
}) {
  return (
    <Field name={name} invalid={form.shown[name] ? true : undefined} className={shared.field} data-entry-field={name}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) form.touch(name)
      }}>
      <FieldLabel className={panel.label}>{label}{star}</FieldLabel>
      <DateInput className={`${draft.note} ${styles.date}`} locale="zh-TW" value={value} required
        min={`${calendarFirstYear}-01-01`} max={`${calendarLastYear}-12-31`} onValueChange={(next) => {
          onChange(next)
          form.changed()
          if (next) form.touch(name)
        }} />
      <ErrorText text={form.shown[name]} />
    </Field>
  )
}

/** Hours 00–23 and minutes on the 10-minute grid, like the shift times; picking an hour first sets the minutes to 00. */
function TimeField({ form, name, label, value, onChange }: {
  form: Form
  name: "startTime" | "endTime"
  label: string
  value: string
  onChange(value: string): void
}) {
  const id = useId()
  const [hour = "", minute = ""] = value ? value.split(":") : []
  const error = form.shown[name]
  const issueId = error ? `${id}-error` : undefined
  function pick(next: string) {
    onChange(next)
    form.changed()
    if (validCalendarTime(next)) form.touch(name)
  }
  return (
    <div className={`${shared.field} ${styles.timeField}`} data-entry-field={name} role="group" aria-labelledby={`${id}-label`}>
      <span id={`${id}-label`} className={panel.label}>{label}{star}</span>
      <div className={draft.timeParts}>
        <TimePart label={`${label}，小時`} name={`${name}-hour`} placeholder="時" value={hour} options={calendarHours}
          issueId={issueId} onChange={(next) => pick(`${next}:${minute || "00"}`)} />
        <span aria-hidden="true">:</span>
        <TimePart label={`${label}，分鐘`} name={`${name}-minute`} placeholder="分" value={minute} options={calendarMinutes}
          issueId={issueId} onChange={(next) => pick(`${hour}:${next}`)} />
      </div>
      {error && <p id={issueId} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{error}</p>}
    </div>
  )
}

function Actions({ saving }: { saving: boolean }) {
  return (
    <div className={shared.formActions}>
      <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
        <X size={18} aria-hidden="true" /><span>取消</span>
      </DialogClose>
      <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
        <Save size={18} aria-hidden="true" /><span>儲存</span>
      </Button>
    </div>
  )
}

function EntryFormFrame({ title, form, saving, onSubmit, children }: {
  title: string
  form: Form
  saving: boolean
  onSubmit(event: FormEvent<HTMLFormElement>): void
  children: ReactNode
}) {
  return <>
    <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
    <form className={`${draft.form} ${styles.form}`} method="post" action="/api/calendar" onSubmit={onSubmit} noValidate
      aria-busy={saving}>
      <div ref={form.root} className={`${draft.fields} ${shared.fields} ${styles.fields}`} inert={saving}>
        <FormError text={form.shown.form} ref={form.formError} />
        {children}
      </div>
      <Actions saving={saving} />
    </form>
  </>
}

/** Moving the start past the end carries the end along, so a one-day item stays one day. */
function useDates(start: string, end: string) {
  const [startDate, setStart] = useState<string | null>(start)
  const [endDate, setEndDate] = useState<string | null>(end)
  return {
    startDate,
    endDate,
    setEndDate,
    setStartDate(next: string | null) {
      setStart(next)
      if (next && (!endDate || endDate < next)) setEndDate(next)
    },
  }
}

export function EventForm({ entry, date, saving, titleField, submit }: {
  entry?: CalendarEntry
  date: string
  saving: boolean
  titleField: RefObject<HTMLInputElement | null>
  submit(values: EventValues): Promise<CalendarError | undefined>
}) {
  const [title, setTitle] = useState(entry?.title ?? "")
  const dates = useDates(entry?.startDate ?? date, entry?.endDate ?? date)
  const [allDay, setAllDay] = useState(entry ? entry.startTime === null : true)
  const [startTime, setStartTime] = useState(entry?.startTime ?? "")
  const [endTime, setEndTime] = useState(entry?.endTime ?? "")
  const [location, setLocation] = useState(entry?.location ?? "")
  const [content, setContent] = useState(entry?.content ?? "")
  const form = useEntryForm(eventFieldErrors({
    title, startDate: dates.startDate ?? "", endDate: dates.endDate ?? "", allDay, startTime, endTime, location, content,
  }))

  return (
    <EntryFormFrame title={entry ? "編輯活動" : "新增活動"} form={form} saving={saving} onSubmit={(event) => form.send(event, () => submit({
      kind: "event", title: trimText(title), startDate: dates.startDate ?? "", endDate: dates.endDate ?? "",
      startTime: allDay ? null : startTime, endTime: allDay ? null : endTime, location: trimText(location) || null,
      content: trimText(content) || null,
    }))}>
      <TextField form={form} name="title" label="名稱" mandatory value={title} limit={entryTitleLimit} inputRef={titleField}
        onChange={setTitle} />
      <div className={styles.pair}>
        <DateField form={form} name="startDate" label="開始日期" value={dates.startDate} onChange={dates.setStartDate} />
        <DateField form={form} name="endDate" label="結束日期" value={dates.endDate} onChange={dates.setEndDate} />
      </div>
      <Field name="timeMode" className={shared.field}>
        <FieldLabel className={panel.label}>時間</FieldLabel>
        <RadioGroup className={shared.radioGroup} value={allDay ? "allDay" : "timed"} onValueChange={(next) => {
          setAllDay(next === "allDay")
          form.changed()
        }}>
          <label className={shared.radioOption}>
            <Radio value="allDay"><RadioIndicator /></Radio><span className={shared.optionText}>全天</span>
          </label>
          <label className={shared.radioOption}>
            <Radio value="timed"><RadioIndicator /></Radio><span className={shared.optionText}>指定時間</span>
          </label>
        </RadioGroup>
      </Field>
      {!allDay && (
        <div className={styles.pair}>
          <TimeField form={form} name="startTime" label="開始時間" value={startTime} onChange={setStartTime} />
          <TimeField form={form} name="endTime" label="結束時間" value={endTime} onChange={setEndTime} />
        </div>
      )}
      <TextField form={form} name="location" label="地點" value={location} limit={locationLimit} onChange={setLocation} />
      <ContentField form={form} label="說明" value={content} onChange={setContent} />
    </EntryFormFrame>
  )
}

export function AnnouncementForm({ entry, date, saving, titleField, submit }: {
  entry?: CalendarEntry
  date: string
  saving: boolean
  titleField: RefObject<HTMLInputElement | null>
  submit(values: AnnouncementValues): Promise<CalendarError | undefined>
}) {
  const [title, setTitle] = useState(entry?.title ?? "")
  const dates = useDates(entry?.startDate ?? date, entry?.endDate ?? date)
  const [content, setContent] = useState(entry?.content ?? "")
  const form = useEntryForm(announcementFieldErrors({
    title, startDate: dates.startDate ?? "", endDate: dates.endDate ?? "", content,
  }))

  return (
    <EntryFormFrame title={entry ? "編輯公告" : "新增公告"} form={form} saving={saving} onSubmit={(event) => form.send(event, () => submit({
      kind: "announcement", title: trimText(title), startDate: dates.startDate ?? "", endDate: dates.endDate ?? "",
      content: trimText(content),
    }))}>
      <TextField form={form} name="title" label="標題" mandatory value={title} limit={entryTitleLimit} inputRef={titleField}
        onChange={setTitle} />
      <div className={styles.pair}>
        <DateField form={form} name="startDate" label="公告開始日" value={dates.startDate} onChange={dates.setStartDate} />
        <DateField form={form} name="endDate" label="公告結束日" value={dates.endDate} onChange={dates.setEndDate} />
      </div>
      <ContentField form={form} label="內容" mandatory value={content} onChange={setContent} />
    </EntryFormFrame>
  )
}
