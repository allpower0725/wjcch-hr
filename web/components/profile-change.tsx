"use client"

import {
  useEffect, useId, useRef, useState, useTransition, type ComponentProps, type FocusEvent, type FormEvent, type ReactNode,
} from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { DateInput } from "@ui-sdk/react/date-input"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel, FieldLegend, FieldSet } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import {
  Check, ChevronDown, CircleAlert, CircleCheck, CircleX, Clock3, Eye, FilePen, Pencil, Plus, Send, Trash2, TriangleAlert, Undo2,
  UserCheck, X,
} from "lucide-react"
import {
  issueKey, listLimit, type ContactInput, type EducationInput, type EducationPart, type EmployeeIssues, type IssueKey,
  type LicenseInput, type LicensePart,
} from "../lib/employee-maintenance"
import type { MyProfileView } from "../lib/profile"
import {
  normalizeSection, profileNoteLimit, profileSectionLabels, profileStatusLabels, reviewerLine, sameSection, sectionIssues,
  sectionValue, trimProfileNote, type ContactField, type LicenseValue, type ProfileFailure, type ProfilePost, type ProfileRequest,
  type ProfileSection, type SectionValue,
} from "../lib/profile-change"
import { LoadingFeedback } from "./loading-state"
import { ProfileDiff, type DiffBody } from "./profile-diff"
import buttons from "./action-button.module.css"
import form from "./employee-maintenance.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./profile-change.module.css"

gsap.registerPlugin(useGSAP)

type ListName = "education" | "licenses"
type EducationRow = EducationInput & { key: number }
type LicenseRow = LicenseInput & { key: number }
type Draft = { contact: ContactInput; education: EducationRow[]; licenses: LicenseRow[]; note: string }
type DateKey = `licenses.${number}.${"validFrom" | "validTo"}`
type Choice = { value: string; label: string }
type Sent = { effective: boolean; reviewer: string | null }

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const unavailable = "無法確認申請是否已送出，請重新載入查看後再試。"
const unchanged = "資料沒有變更。"
const partialDate = "日期未填完整，請補齊或清空。"
const unsavedChanges = "尚有未送出的變更，請按「放棄變更」或「送出申請」。"
const fieldLabels: Record<ContactField, string> = {
  mobilePhone: "手機", phoneArea: "電話區碼", phoneNumber: "電話號碼", phoneExt: "院內分機", email: "電子郵件",
  addressCity: "縣市", addressDistrict: "鄉鎮市區", addressDetail: "地址",
}
const partLabels: Record<EducationPart | LicensePart, string> = {
  school: "學校", major: "科系", highest: "最高學歷", licenseTypeId: "證照種類", certificateNo: "證號", validFrom: "起日",
  validTo: "迄日",
}
const listLabels: Record<ListName, string> = { education: "學歷", licenses: "證照" }
const noteExamples: Record<ProfileSection, string> = { contact: "例如換了新手機", education: "例如取得新學位", licenses: "例如證照已換發" }

async function postProfile(body: ProfilePost): Promise<{ caseId: string; effective: boolean } | ProfileFailure> {
  try {
    const response = await fetch("/api/profile", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) return { status: response.status, ...result, error: result?.error || unavailable }
    return result
  } catch {
    return { status: 503, error: unavailable }
  }
}

function rowOf(key: string): { list: ListName; index: number; part: string } | undefined {
  const match = /^(education|licenses)\.(\d+)\.(\w+)$/.exec(key)
  return match ? { list: match[1] as ListName, index: Number(match[2]), part: match[3] } : undefined
}

function issueLabel(key: string) {
  const row = rowOf(key)
  if (!row) return key === "note" ? "申請說明" : fieldLabels[key as ContactField]
  return `第 ${row.index + 1} 筆${listLabels[row.list]}的${partLabels[row.part as EducationPart | LicensePart]}`
}

/** The control a person would type in or pick from first; a select keeps its value in a hidden text area of its own. */
function control(field: Element) {
  if (field instanceof HTMLButtonElement) return field
  return field.querySelector<HTMLElement>(
    ':is(input:not([type="hidden"]), textarea, button):not(:disabled, [tabindex="-1"], [aria-hidden="true"])')
}

function sendValue<S extends ProfileSection>(section: S, values: Draft): SectionValue[S] {
  const all: SectionValue = {
    contact: values.contact,
    education: values.education.map(({ id, school, major, highest }) => ({ id, school, major, highest })),
    licenses: values.licenses.map(({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }) =>
      ({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry })),
  }
  return all[section]
}

/** A new request can start unless one waits, or was returned to be sent again. */
const usable = (request: ProfileRequest | null) =>
  !request || request.status === "approved" || request.status === "rejected" || (request.status === "returned" && !request.canResubmit)

/** The card heading of each section; focus goes there once a request is sent or withdrawn, since its button leaves. */
export const profileHeadings: Record<ProfileSection, string> = {
  contact: "profile-contact", education: "profile-education", licenses: "profile-licenses",
}

/** 修改 on a card's title row, while no request of that section waits or was returned. */
export function ProfileChangeButton({ section, view }: { section: ProfileSection; view: MyProfileView }) {
  if (!usable(view.requests[section])) return null
  return <ChangeDialog section={section} view={view} />
}

/** Where the latest request of a section stands, with what can be done about it. */
export function ProfileRequestStrip({ section, view }: { section: ProfileSection; view: MyProfileView }) {
  const request = view.requests[section]
  if (!request) return null
  const label = profileSectionLabels[section]
  const Icon = { submitted: Clock3, returned: Undo2, rejected: CircleX, approved: CircleCheck }[request.status]
  const at = request.status === "submitted" ? request.submittedAt : request.closedAt ?? request.submittedAt
  const when = <time dateTime={at}>{timestamp.format(new Date(at))}</time>
  return (
    <div className={styles.strip} data-status={request.status}>
      <span className={styles.stripIcon}><Icon size={20} aria-hidden="true" /></span>
      <div className={styles.stripBody}>
        <p className={styles.stripTitle}>
          <span className={styles.stripTag}>{profileStatusLabels[request.status]}</span>
          <span>{label}修改申請</span>
        </p>
        {request.status === "submitted" && <p className={styles.stripMeta}>{when} 送出・{request.reviewer ?? "待指派"} 審核</p>}
        {request.status === "approved" && <p className={styles.stripMeta}>{when} 核准生效</p>}
        {(request.status === "returned" || request.status === "rejected") && <>
          <p className={styles.stripMeta}>{when} {request.status === "returned" ? "退回" : "未通過"}</p>
          {request.reason && <p className={styles.reason}>原因：{request.reason}</p>}
        </>}
        {request.blockReason && <p className={styles.block}><TriangleAlert size={16} aria-hidden="true" />{request.blockReason}</p>}
      </div>
      {request.status === "submitted" && <div className={styles.stripActions}>
        <RequestView section={section} request={request} view={view} />
        {request.canWithdraw && <WithdrawAction section={section} caseId={request.caseId} />}
      </div>}
      {request.status === "returned" && request.canResubmit && <div className={styles.stripActions}>
        <ChangeDialog section={section} view={view} previous={request} />
      </div>}
    </div>
  )
}

function useRefresh(message: string) {
  const router = useRouter()
  const [moving, start] = useTransition()
  return { feedback: <LoadingFeedback message={moving ? message : undefined} />, refresh: () => start(() => router.refresh()) }
}

function ChangeDialog({ section, view, previous }: { section: ProfileSection; view: MyProfileView; previous?: ProfileRequest }) {
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [dismissMessage, setDismissMessage] = useState("")
  const [sent, setSent] = useState<Sent>()
  const [formKey, setFormKey] = useState(0)
  const { feedback, refresh } = useRefresh("正在更新我的資料…")
  const label = profileSectionLabels[section]

  // The result stays until the dialog opens again, so it does not flash back to the form while closing and focus can
  // still go to the heading.
  function show() {
    setSent(undefined)
    setDirty(false)
    setDismissMessage("")
    setFormKey((key) => key + 1)
    setOpen(true)
  }

  function close() {
    setOpen(false)
    if (sent) refresh()
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending && !dirty}
      onDismissAttempt={() => { if (!sending) setDismissMessage(unsavedChanges) }}
      onOpenChange={(next) => {
        if (sending) return
        if (next) show()
        else close()
      }}>
      {feedback}
      <LoadingFeedback message={sending ? "正在送出申請…" : undefined} />
      {previous ? (
        <DialogTrigger render={<Button />} className={buttons.basic} data-tone="primary">
          <FilePen size={18} aria-hidden="true" /><span>修改後重新送出</span>
        </DialogTrigger>
      ) : (
        <DialogTrigger render={<Button />} className={`${buttons.basic} ${styles.edit}`} data-tone="primary" aria-label={`修改${label}`}>
          <Pencil size={18} aria-hidden="true" /><span>修改</span>
        </DialogTrigger>
      )}
      <DialogContent className={`${draft.dialog} ${styles.dialog}`} finalFocus={sent ? `#${profileHeadings[section]}` : undefined}>
        <div className={draft.dialogStack}>
          {sent ? <Done title={sent.effective ? `已更新${label}` : "已送出申請"}
            text={sent.effective ? `${label}已更新，立即生效。`
              : `${label}的修改已送出${sent.reviewer ? `，由 ${sent.reviewer} 審核` : ""}，核准後才會更新。`} />
            : <ChangeForm key={formKey} section={section} view={view} previous={previous} sending={sending} setSending={setSending}
              dismissMessage={dismissMessage} edit={() => setDismissMessage("")} dirtyChange={setDirty}
              onSent={(effective) => setSent({ effective, reviewer: view.reviewer?.self ? null : view.reviewer?.name ?? null })} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function Done({ title, text }: { title: string; text: string }) {
  const root = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const message = useId()
  // The form that had focus is gone; move focus to the way out, which also reads the result.
  useEffect(() => { close.current?.focus() }, [])
  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-done-icon]", { scale: 0.6, opacity: 0, duration: 0.45, ease: "back.out(1.8)", clearProps: "transform,opacity" })
    })
    return () => media.revert()
  }, { scope: root })
  return <div ref={root} className={styles.done}>
    <span className={styles.doneIcon} data-done-icon><CircleCheck size={32} aria-hidden="true" /></span>
    <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
    <DialogDescription id={message} className={draft.description}>{text}</DialogDescription>
    <div className={shared.formActions}>
      <DialogClose ref={close} render={<Button />} className={buttons.basic} data-tone="neutral" aria-describedby={message}>
        <Check size={18} aria-hidden="true" /><span>完成</span>
      </DialogClose>
    </div>
  </div>
}

function ChangeForm({ section, view, previous, sending, setSending, dismissMessage, edit, dirtyChange, onSent }: {
  section: ProfileSection
  view: MyProfileView
  previous?: ProfileRequest
  sending: boolean
  setSending(value: boolean): void
  dismissMessage: string
  edit(): void
  dirtyChange(dirty: boolean): void
  onSent(effective: boolean): void
}) {
  const id = useId()
  const label = profileSectionLabels[section]
  const current = sectionValue(view.profile, section)
  const [original] = useState<Draft>(() => {
    const start = (previous?.after ?? current) as SectionValue[typeof section]
    const pick = <K extends ProfileSection>(key: K) => (key === section ? start : sectionValue(view.profile, key)) as SectionValue[K]
    return {
      contact: pick("contact"),
      education: pick("education").map((row, key) => ({ ...row, key })),
      licenses: pick("licenses").map(({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }, key) =>
        ({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry, key })),
      note: previous?.note ?? "",
    }
  })
  const [values, setValues] = useState(original)
  const latest = useRef(original)
  const nextKey = useRef(listLimit)
  const [errors, setErrors] = useState<EmployeeIssues>({})
  const [serverErrors, setServerErrors] = useState<EmployeeIssues>({})
  const [formError, setFormError] = useState<string>()
  const [announcement, setAnnouncement] = useState("")
  const [focusRequest, setFocusRequest] = useState(0)
  const [focusField, setFocusField] = useState<{ key: string }>()
  const formRef = useRef<HTMLFormElement>(null)
  const formErrorRef = useRef<HTMLParagraphElement>(null)
  const touched = useRef(new Set<string>())
  const announced = useRef(new Map<string, string>())
  const announceTimer = useRef<number>(undefined)
  const dirty = !sameSection(section, normalizeSection(section, sendValue(section, values)),
    normalizeSection(section, sendValue(section, original))) || trimProfileNote(values.note) !== trimProfileNote(original.note)

  useEffect(() => { dirtyChange(dirty) }, [dirty, dirtyChange])
  useEffect(() => () => window.clearTimeout(announceTimer.current), [])

  useEffect(() => {
    if (!focusRequest) return
    // Field marks itself invalid after it commits, so look for the first invalid field on the next frame.
    const frame = requestAnimationFrame(() => {
      const field = formRef.current?.querySelector('[data-slot="field"][data-invalid]')
      const target = formErrorRef.current ?? (field && control(field))
      target?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequest])

  useEffect(() => {
    if (!focusField) return
    const field = formRef.current?.querySelector(`[data-field="${focusField.key}"]`)
    ;(field && control(field))?.focus()
  }, [focusField])

  /** A date typed only in part reads as no date, so the input's own state tells it apart from an empty one. */
  function partial(key: DateKey, next: Draft) {
    const row = rowOf(key)
    const license = row && next.licenses[row.index]
    if (!license || (row.part === "validTo" && license.noExpiry)) return false
    return license[row.part as "validFrom" | "validTo"] === null
      && Boolean(formRef.current?.querySelector(`[data-field="${key}"] [data-slot="date-input"]:not([data-empty])`))
  }

  function issuesFor(next: Draft) {
    const found = sectionIssues(section, normalizeSection(section, sendValue(section, next)))
    if (section === "licenses") {
      next.licenses.forEach((_, index) => {
        for (const part of ["validFrom", "validTo"] as const) {
          const key: DateKey = `licenses.${index}.${part}`
          if (partial(key, next)) found[key] = partialDate
        }
      })
    }
    if (Array.from(trimProfileNote(next.note)).length > profileNoteLimit) found.note = `申請說明最多 ${profileNoteLimit} 字。`
    return found
  }

  function announce(text: string) {
    window.clearTimeout(announceTimer.current)
    setAnnouncement("")
    // Wait until the screen reader has read the field that receives focus next.
    announceTimer.current = window.setTimeout(() => setAnnouncement(text), 500)
  }

  function commit(next: Draft) {
    latest.current = next
    setValues(next)
    edit()
    setFormError(undefined)
  }

  /** Checks the changed field as it is typed in; within a list every row, since rows are compared with each other. */
  function update(next: Draft, changed: IssueKey) {
    commit(next)
    touched.current.add(changed)
    setServerErrors((now) => now[changed] ? { ...now, [changed]: undefined } : now)
    const found = issuesFor(next)
    const list = rowOf(changed)?.list
    setErrors((now) => {
      const keys = new Set<string>([changed, ...(changed === "phoneArea" ? ["phoneNumber"] : [])])
      if (list) for (const key of [...Object.keys(now), ...touched.current]) if (rowOf(key)?.list === list) keys.add(key)
      const result: EmployeeIssues = { ...now }
      for (const key of keys as Set<IssueKey>) if (touched.current.has(key) || now[key]) result[key] = found[key]
      return result
    })
    if (!found[changed]) {
      announced.current.delete(changed)
      window.clearTimeout(announceTimer.current)
      setAnnouncement("")
    }
  }

  function blur(key: IssueKey) {
    const date = /\.(validFrom|validTo)$/.test(key)
    if (!touched.current.has(key) && !(date && partial(key as DateKey, latest.current))) return
    const message = issuesFor(latest.current)[key]
    if (message !== errors[key]) setErrors((now) => ({ ...now, [key]: message }))
    if (!message) announced.current.delete(key)
    else if (announced.current.get(key) !== message) {
      announced.current.set(key, message)
      announce(`${issueLabel(key)}：${message}`)
    }
  }

  const changeContact = (field: ContactField, value: string) =>
    update({ ...latest.current, contact: { ...latest.current.contact, [field]: value } }, field)

  function changeEducation(index: number, part: EducationPart, value: Partial<EducationInput>) {
    const now = latest.current
    // Only one row is the highest, so marking one clears the others.
    const education = now.education.map((row, at) => at === index ? { ...row, ...value } : value.highest ? { ...row, highest: false } : row)
    update({ ...now, education }, `education.${index}.${part}`)
  }

  function changeLicense(index: number, part: LicensePart, value: Partial<LicenseInput>) {
    const now = latest.current
    update({ ...now, licenses: now.licenses.map((row, at) => at === index ? { ...row, ...value } : row) }, `licenses.${index}.${part}`)
  }

  function addRow(list: ListName) {
    const now = latest.current
    const key = nextKey.current++
    const next: Draft = list === "education"
      ? { ...now, education: [...now.education, { key, id: null, school: null, major: null, highest: false }] }
      : { ...now, licenses: [...now.licenses,
        { key, id: null, licenseTypeId: null, certificateNo: null, validFrom: null, validTo: null, noExpiry: false }] }
    commit(next)
    setFocusField({ key: `${list}.${next[list].length - 1}.${list === "education" ? "school" : "licenseTypeId"}` })
  }

  /** Rows below the removed one move up, and so do their errors. */
  function removeRow(list: ListName, index: number) {
    const now = latest.current
    const next: Draft = { ...now, [list]: now[list].filter((_, at) => at !== index) }
    commit(next)
    const moved = (key: string) => {
      const row = rowOf(key)
      if (!row || row.list !== list || row.index < index) return key
      return row.index === index ? undefined : `${list}.${row.index - 1}.${row.part}`
    }
    const shift = (issues: EmployeeIssues) => Object.fromEntries(Object.entries(issues).flatMap(([key, text]) => {
      const to = moved(key)
      return to ? [[to, text]] : []
    })) as EmployeeIssues
    touched.current = new Set([...touched.current].flatMap((key) => moved(key) ?? []))
    announced.current = new Map([...announced.current].flatMap(([key, text]) => {
      const to = moved(key)
      return to ? [[to, text] as const] : []
    }))
    setServerErrors(shift)
    const found = issuesFor(next)
    setErrors((issues) => {
      const result = shift(issues)
      for (const key of Object.keys(result) as IssueKey[]) {
        if (rowOf(key)?.list === list && result[key] !== partialDate) result[key] = found[key]
      }
      return result
    })
    announce(`已移除第 ${index + 1} 筆${listLabels[list]}。`)
    setFocusField({ key: `${list}.add` })
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    const now = latest.current
    const found = issuesFor(now)
    setErrors(found)
    setServerErrors({})
    setFormError(undefined)
    window.clearTimeout(announceTimer.current)
    setAnnouncement("")
    if (Object.values(found).some(Boolean)) {
      setFocusRequest((count) => count + 1)
      return
    }
    const value = normalizeSection(section, sendValue(section, now))
    if (sameSection(section, value, normalizeSection(section, current))) {
      setFormError(unchanged)
      setFocusRequest((count) => count + 1)
      return
    }
    const note = trimProfileNote(now.note)
    setSending(true)
    const result = await postProfile({
      action: "profileSubmit", section, value, ...(note && { note }), ...(previous && { previousCaseId: previous.caseId }),
    } as ProfilePost)
    setSending(false)
    if (!("error" in result)) {
      onSent(result.effective)
      return
    }
    const key = issueKey(result)
    if (key && (key === "note" || key in fieldLabels || rowOf(key))) setServerErrors({ [key]: result.error })
    else setFormError(result.error)
    setFocusRequest((count) => count + 1)
  }

  const error = (key: IssueKey) => errors[key] ?? serverErrors[key]
  const invalid = (key: IssueKey) => error(key) ? true : undefined
  const message = (key: IssueKey) => {
    const text = error(key)
    return text && <FieldError match className={form.fieldError}><ErrorMark />{text}</FieldError>
  }
  const fieldLabel = (text: string, required = false) => (
    <FieldLabel className={`${panel.label} ${form.fieldLabel}`}>
      {text}{required && <span className="required-mark" aria-hidden="true">*</span>}
    </FieldLabel>
  )

  function textInput(key: IssueKey, text: string, value: string | null, onChange: (value: string) => void, settings: {
    required?: boolean
    wide?: boolean
    placeholder?: string
    area?: string
    input?: Partial<Pick<ComponentProps<typeof Input>, "type" | "inputMode" | "autoCapitalize" | "autoComplete">>
    identifier?: boolean
  } = {}) {
    return (
      <Field name={key} invalid={invalid(key)} data-field={key} style={settings.area ? { gridArea: settings.area } : undefined}
        className={`${form.formField} ${settings.wide ? form.wide : ""}`}>
        {fieldLabel(text, settings.required)}
        <Input className={draft.note} value={value ?? ""} required={settings.required} placeholder={settings.placeholder}
          autoComplete="off" {...(settings.identifier ? { autoCorrect: "off", autoCapitalize: "characters", spellCheck: false } : {})}
          {...settings.input} onValueChange={onChange} onBlur={() => blur(key)} />
        {message(key)}
      </Field>
    )
  }

  const contactField = (field: ContactField, settings: Parameters<typeof textInput>[4] = {}) =>
    textInput(field, fieldLabels[field], values.contact[field], (value) => changeContact(field, value), settings)

  function dateInput(key: DateKey, text: string, value: string | null, onChange: (value: string | null) => void,
    settings: { disabled?: boolean; area: string }) {
    return (
      <Field name={key} invalid={invalid(key)} className={form.formField} data-field={key} style={{ gridArea: settings.area }}
        onBlur={(event: FocusEvent<HTMLElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) blur(key)
        }}>
        {fieldLabel(text)}
        <DateInput className={`${draft.note} ${form.date}`} locale="zh-TW" value={value} disabled={settings.disabled}
          onValueChange={onChange} />
        {message(key)}
      </Field>
    )
  }

  function licenseChoices(row: LicenseRow): Choice[] {
    const items = view.licenseTypes.map((type) => ({ value: String(type.id), label: type.name }))
    if (row.licenseTypeId !== null && !view.licenseTypes.some((type) => type.id === row.licenseTypeId)) {
      const asked = previous?.after as LicenseValue[] | undefined
      const name = [...view.profile.licenses, ...asked ?? []].find((item) => item.licenseTypeId === row.licenseTypeId)?.name
      items.unshift({ value: String(row.licenseTypeId), label: `${name ?? "未知"}（已停用）` })
    }
    return items
  }

  const removeButton = (list: ListName, index: number) => (
    <Button type="button" className={`${buttons.basic} ${form.remove}`} data-tone="danger" style={{ gridArea: "remove" }}
      onClick={() => removeRow(list, index)}>
      <Trash2 size={18} aria-hidden="true" /><span className="sr-only">移除第 {index + 1} 筆{listLabels[list]}</span>
    </Button>
  )

  const addButton = (list: ListName) => values[list].length < listLimit && (
    <Button type="button" className={`${buttons.basic} ${form.add}`} data-tone="neutral" data-field={`${list}.add`}
      onClick={() => addRow(list)}>
      <Plus size={18} aria-hidden="true" /><span>新增{listLabels[list]}</span>
    </Button>
  )

  let fields: ReactNode
  if (section === "contact") {
    fields = <div className={form.formGrid}>
      {contactField("mobilePhone", { placeholder: "0912345678", input: { type: "tel", inputMode: "tel", autoComplete: "tel" } })}
      {contactField("phoneExt", { placeholder: "例如 123", input: { inputMode: "numeric" } })}
      {contactField("phoneArea", { placeholder: "例如 04", input: { inputMode: "numeric" } })}
      {contactField("phoneNumber", { placeholder: "例如 23380000", input: { type: "tel", inputMode: "tel" } })}
      {contactField("email", { wide: true, placeholder: "name@example.com",
        input: { type: "email", inputMode: "email", autoCapitalize: "none", autoComplete: "email" } })}
      {contactField("addressCity", { placeholder: "例如 臺中市" })}
      {contactField("addressDistrict", { placeholder: "例如 烏日區" })}
      {contactField("addressDetail", { wide: true, placeholder: "路名與門牌" })}
    </div>
  } else if (section === "education") {
    fields = <div className={form.entries}>
      {values.education.length === 0 && <p className={styles.noRows}>目前沒有學歷，按「新增學歷」加入。</p>}
      {values.education.map((row, index) => (
        <FieldSet key={row.key} className={form.entry} data-kind="education">
          <FieldLegend className="sr-only">第 {index + 1} 筆學歷</FieldLegend>
          {textInput(`education.${index}.school`, "學校", row.school, (value) => changeEducation(index, "school", { school: value }),
            { required: true, placeholder: "例如 中臺科技大學", area: "school" })}
          {textInput(`education.${index}.major`, "科系", row.major, (value) => changeEducation(index, "major", { major: value }),
            { placeholder: "例如 護理系", area: "major" })}
          <label className={`${shared.radioOption} ${form.toggle}`} style={{ gridArea: "toggle" }}>
            <Checkbox checked={row.highest} onCheckedChange={(checked) => changeEducation(index, "highest", { highest: checked === true })}>
              <CheckboxIndicator><Check size={14} aria-hidden="true" /></CheckboxIndicator>
            </Checkbox>
            <span className={shared.optionText}>最高學歷</span>
          </label>
          {removeButton("education", index)}
          {error(`education.${index}.highest`) && <p className={form.fieldError} style={{ gridArea: "note" }}>
            <ErrorMark />{error(`education.${index}.highest`)}
          </p>}
        </FieldSet>
      ))}
      {addButton("education")}
    </div>
  } else {
    fields = <div className={form.entries}>
      {values.licenses.length === 0 && <p className={styles.noRows}>目前沒有證照，按「新增證照」加入。</p>}
      {values.licenses.map((row, index) => {
        const key = `licenses.${index}.licenseTypeId` as const
        const items = licenseChoices(row)
        return (
          <FieldSet key={row.key} className={form.entry} data-kind="license">
            <FieldLegend className="sr-only">第 {index + 1} 筆證照</FieldLegend>
            <Field name={key} invalid={invalid(key)} data-field={key} style={{ gridArea: "type" }} className={form.formField}>
              {fieldLabel("證照種類", true)}
              <Select items={items} value={row.licenseTypeId === null ? null : String(row.licenseTypeId)}
                placeholder="請選擇，清單沒有的請洽人事" required presentation="auto"
                onValueChange={(next) => changeLicense(index, "licenseTypeId", { licenseTypeId: next === null ? null : Number(next) })}>
                <SelectTrigger className={`${panel.trigger} ${form.choice}`}>
                  <SelectValue className={`${panel.triggerValue} ${styles.typeValue}`} />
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
              {message(key)}
            </Field>
            {textInput(`licenses.${index}.certificateNo`, "證號", row.certificateNo,
              (value) => changeLicense(index, "certificateNo", { certificateNo: value }),
              { placeholder: "證書上的字號", identifier: true, area: "number" })}
            {removeButton("licenses", index)}
            {dateInput(`licenses.${index}.validFrom`, "起日", row.validFrom,
              (value) => changeLicense(index, "validFrom", { validFrom: value }), { area: "from" })}
            {dateInput(`licenses.${index}.validTo`, "迄日", row.noExpiry ? null : row.validTo,
              (value) => changeLicense(index, "validTo", { validTo: value }), { disabled: row.noExpiry, area: "to" })}
            <label className={`${shared.radioOption} ${form.toggle}`} style={{ gridArea: "toggle" }}>
              <Checkbox checked={row.noExpiry}
                onCheckedChange={(checked) => changeLicense(index, "validTo", { noExpiry: checked === true })}>
                <CheckboxIndicator><Check size={14} aria-hidden="true" /></CheckboxIndicator>
              </Checkbox>
              <span className={shared.optionText}>永久有效</span>
            </label>
          </FieldSet>
        )
      })}
      {addButton("licenses")}
    </div>
  }

  return <>
    <DialogTitle className={draft.dialogTitle}>{previous ? `修改後重新送出${label}` : `修改${label}`}</DialogTitle>
    <DialogDescription className={draft.description}>
      {previous ? "已帶入上次申請的內容，修改後再送出。" : "送出後經審核才會更新。"}
    </DialogDescription>
    <form ref={formRef} className={`${draft.form} ${styles.form}`} method="post" action="/api/profile" onSubmit={submit} noValidate
      aria-busy={sending}>
      <div className={`${draft.fields} ${styles.body}`} inert={sending}>
        {formError && <p ref={formErrorRef} tabIndex={-1} className="notice error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />{formError}</p>}
        {previous?.reason && <p className={styles.returned}><Undo2 size={18} aria-hidden="true" />退回原因：{previous.reason}</p>}
        {fields}
        <Field name="note" invalid={invalid("note")} data-field="note" className={`${form.formField} ${styles.note}`}>
          {fieldLabel("申請說明")}
          <Textarea className={`${draft.note} ${form.textarea}`} rows={2} autoResize value={values.note}
            placeholder={`${noteExamples[section]}，最多 ${profileNoteLimit} 字`}
            onValueChange={(value) => update({ ...latest.current, note: value }, "note")} onBlur={() => blur("note")} />
          {message("note")}
        </Field>
        <p id={`${id}-reviewer`} className={styles.reviewer}><UserCheck size={18} aria-hidden="true" />{reviewerLine(view.reviewer)}</p>
      </div>
      <p className="sr-only" aria-live="polite">{announcement}</p>
      <div className={`${shared.formActions} ${styles.actions}`}>
        {dismissMessage && <p className={`notice error ${styles.dismiss}`} role="alert">{dismissMessage}</p>}
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="primary" disabled={sending} focusableWhenDisabled
          aria-describedby={`${id}-reviewer`}>
          <Send size={18} aria-hidden="true" /><span>送出申請</span>
        </Button>
      </div>
    </form>
  </>
}

function ErrorMark() {
  return <><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span></>
}

function RequestView({ section, request, view }: { section: ProfileSection; request: ProfileRequest; view: MyProfileView }) {
  const label = profileSectionLabels[section]
  return (
    <Dialog presentation="auto">
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Eye size={18} aria-hidden="true" /><span>查看申請</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${styles.dialog}`}>
        <div className={draft.dialogStack}>
          <DialogTitle className={draft.dialogTitle}>{label}修改申請</DialogTitle>
          <DialogDescription className={draft.description}>
            <time dateTime={request.submittedAt}>{timestamp.format(new Date(request.submittedAt))}</time> 送出・
            {request.reviewer ?? "待指派"} 審核
          </DialogDescription>
          <div className={`${draft.form} ${styles.form}`}>
            <div className={`${draft.fields} ${styles.body}`}>
              <ProfileDiff body={{ section, before: request.before, after: request.after } as DiffBody}
                licenseTypes={view.licenseTypes} />
              {request.note && <p className={styles.noteText}><span>申請說明</span>{request.note}</p>}
            </div>
            <div className={shared.formActions}>
              <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
                <X size={18} aria-hidden="true" /><span>關閉</span>
              </DialogClose>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function WithdrawAction({ section, caseId }: { section: ProfileSection; caseId: string }) {
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  const safe = useRef<HTMLButtonElement>(null)
  const { feedback, refresh } = useRefresh("正在更新我的資料…")
  const label = profileSectionLabels[section]

  function show() {
    setDone(false)
    setError("")
    setOpen(true)
  }

  function close() {
    setOpen(false)
    if (done) refresh()
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setSending(true)
    const result = await postProfile({ action: "profileWithdraw", caseId })
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) show()
      else close()
    }}>
      {feedback}
      <LoadingFeedback message={sending ? "正在取回申請…" : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Undo2 size={18} aria-hidden="true" /><span>取回</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${styles.modal}`} initialFocus={() => safe.current}
        finalFocus={done ? `#${profileHeadings[section]}` : undefined}>
        <div className={draft.dialogStack}>
          {done ? <Done title="已取回申請" text={`${label}維持原本的資料，可以重新修改後再送出。`} /> : <>
            <DialogTitle className={draft.dialogTitle}>確認取回</DialogTitle>
            <DialogDescription className={draft.description}>
              取回後，這次{label}的修改不會送審，資料維持原樣。
            </DialogDescription>
            <form className={draft.form} method="post" action="/api/profile" onSubmit={send} aria-busy={sending}>
              <div className={draft.fields}>
                {error && <p ref={formError} tabIndex={-1} className="notice error" role="alert">
                  <CircleAlert size={18} aria-hidden="true" />{error}</p>}
              </div>
              <div className={shared.formActions}>
                <DialogClose ref={safe} render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral"
                  disabled={sending}>
                  <X size={18} aria-hidden="true" /><span>取消</span>
                </DialogClose>
                <Button type="submit" className={buttons.basic} data-tone="neutral" disabled={sending} focusableWhenDisabled>
                  <Undo2 size={18} aria-hidden="true" /><span>確認取回</span>
                </Button>
              </div>
            </form>
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
