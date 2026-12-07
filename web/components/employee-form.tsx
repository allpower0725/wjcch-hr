"use client"

import { useEffect, useRef, useState, type ComponentProps, type CSSProperties, type FocusEvent, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { DateInput } from "@ui-sdk/react/date-input"
import { DialogClose, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { Check, ChevronDown, CircleAlert, Info, Save, X } from "lucide-react"
import { blankEmployee, employeeInput, employeeIssues, employmentLabels, normalizeEmployee, taipeiToday, unitLabels,
  type EmployeeField, type EmployeeInput, type EmployeeIssues, type EmployeeOption, type EmployeeOptions,
  type EmployeeRecord, type EmployeeSaveError, type Employment } from "../lib/employee-maintenance"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type TextField = "employeeNo" | "name" | "nationalId" | "mobilePhone" | "phoneArea" | "phoneNumber" | "phoneExt" | "email"
  | "addressCity" | "addressDistrict" | "addressDetail" | "attendanceExceptionReason"
type DateField = "birthDate" | "hireDate" | "resignDate"
type OptionField = "unitId" | "jobDutyId" | "jobTitleId" | "employmentTypeId"
type Choice = { value: string; label: string; text?: string; depth?: number }
type InputSettings = Partial<Pick<ComponentProps<typeof Input>,"type" | "inputMode" | "autoCapitalize" | "enterKeyHint">>

const fieldLabels: Record<EmployeeField, string> = {
  employeeNo: "員工編號", name: "姓名", gender: "性別", birthDate: "出生日期", nationalId: "身分證號", unitId: "單位",
  jobDutyId: "職務", jobTitleId: "職稱", employmentTypeId: "聘用類別", employment: "人事狀態", hireDate: "到職日",
  resignDate: "離職日", mobilePhone: "手機", phoneArea: "電話區碼", phoneNumber: "電話號碼", phoneExt: "院內分機",
  email: "電子郵件", addressCity: "縣市", addressDistrict: "鄉鎮市區", addressDetail: "地址", attendanceRequired: "需打卡",
  attendanceExceptionReason: "免打卡原因", note: "備註",
}

// A change to one of these can settle or raise the error shown on the fields listed with it.
const dependents: Partial<Record<EmployeeField, EmployeeField[]>> = {
  employment: ["resignDate"], hireDate: ["resignDate"], phoneArea: ["phoneNumber"], attendanceRequired: ["attendanceExceptionReason"],
}
const dateFields: DateField[] = ["birthDate", "hireDate", "resignDate"]
const partialDate = "日期未填完整，請補齊或清空。"
const birthReminder = "出生日期用於 LINE 綁定時核對身分，請確認與證件相符。"
const statusReminder = "人事狀態會影響登入、排班名單與功能使用權。"
const noteLimit = 1000

const genders: Choice[] = [{ value: "M", label: "男" }, { value: "F", label: "女" }, { value: "none", label: "未填" }]
const statuses = (Object.keys(employmentLabels) as Employment[]).map((value) => ({ value, label: employmentLabels[value] }))
const attendance: Choice[] = [{ value: "yes", label: "是" }, { value: "no", label: "否" }]

const sameInput = (left: EmployeeInput, right: EmployeeInput) =>
  JSON.stringify(normalizeEmployee(left)) === JSON.stringify(normalizeEmployee(right))

/** The current choice stays listed even after it was retired, so saving other fields keeps it. */
function choices(list: EmployeeOption[], current: number | null, currentName: string | null): Choice[] {
  const items = list.map((option) => ({ value: String(option.id), label: option.name }))
  if (current !== null && !list.some((option) => option.id === current)) {
    items.unshift({ value: String(current), label: `${currentName ?? "未知"}（已停用）` })
  }
  return items
}

function unitChoices(options: EmployeeOptions, record?: EmployeeRecord): Choice[] {
  const labels = unitLabels(options.units)
  const items: Choice[] = options.units.map((unit) => ({
    value: String(unit.id), label: labels.get(unit.id) ?? unit.name, text: unit.name, depth: unit.depth,
  }))
  if (record?.unitId != null && !options.units.some((unit) => unit.id === record.unitId)) {
    items.unshift({ value: String(record.unitId), label: `${record.unitPath ?? "未知"}（已停用）`, depth: 0 })
  }
  return items
}

/**
 * The control a person would type in or pick from first: the radio in the tab order, then any other control. A select
 * keeps its value in a hidden text area of its own, which is left out.
 */
function control(field: Element) {
  return field.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? field.querySelector<HTMLElement>(
    ':is(input:not([type="hidden"]), textarea, button):not(:disabled, [tabindex="-1"], [aria-hidden="true"])')
}

export function EmployeeForm({ record, options, canEditIdentity, self, saving, dismissMessage, edit, dirtyChange, cancel, save }: {
  /** The employee being edited; nothing when adding one. */
  record?: EmployeeRecord
  options: EmployeeOptions
  canEditIdentity: boolean
  /** Whether the person signed in is editing their own record. */
  self: boolean
  saving: boolean
  dismissMessage: string
  edit(): void
  dirtyChange(dirty: boolean): void
  /** Leaves an edit for the record's details. */
  cancel(): void
  save(employee: EmployeeInput): Promise<EmployeeSaveError | undefined>
}) {
  const [original] = useState(() => record ? employeeInput(record) : blankEmployee())
  const [values, setValues] = useState(original)
  // Changes can arrive faster than renders, as when two radios are picked in one go, so each builds on the latest.
  const latest = useRef(original)
  const [errors, setErrors] = useState<EmployeeIssues>({})
  // Errors from the database, like a number already in use, stay until their field changes.
  const [serverErrors, setServerErrors] = useState<EmployeeIssues>({})
  const [formError, setFormError] = useState<string>()
  const [announcement, setAnnouncement] = useState("")
  const [focusRequest, setFocusRequest] = useState(0)
  const formRef = useRef<HTMLFormElement>(null)
  const formErrorRef = useRef<HTMLParagraphElement>(null)
  const touched = useRef(new Set<EmployeeField>())
  const announceTimer = useRef<number>(undefined)
  const creating = !record
  const identityLocked = !creating && !canEditIdentity
  const statusLocked = !creating && self
  const dirty = !sameInput(values, original)

  useEffect(() => { dirtyChange(dirty) }, [dirty, dirtyChange])
  useEffect(() => () => {
    dirtyChange(false)
    window.clearTimeout(announceTimer.current)
  }, [dirtyChange])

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

  /** A date typed only in part reads as no date, so the input's own state tells it apart from an empty one. */
  function partial(field: DateField, next: EmployeeInput) {
    if (field === "resignDate" && next.employment !== "resigned") return false
    return next[field] === null
      && Boolean(formRef.current?.querySelector(`[data-field="${field}"] [data-slot="date-input"]:not([data-empty])`))
  }

  function issuesFor(next: EmployeeInput) {
    const found = employeeIssues(normalizeEmployee(next), { creating, today: taipeiToday(), original })
    for (const field of dateFields) if (partial(field, next)) found[field] = partialDate
    return found
  }

  const shown = (field: EmployeeField) => {
    if (identityLocked && (field === "employeeNo" || field === "nationalId")) return false
    if (statusLocked && field === "employment") return false
    if (field === "resignDate") return values.employment === "resigned"
    if (field === "attendanceExceptionReason") return !values.attendanceRequired
    return true
  }

  function announce(text: string) {
    window.clearTimeout(announceTimer.current)
    setAnnouncement("")
    // Wait until the screen reader has read the field that receives focus next.
    announceTimer.current = window.setTimeout(() => setAnnouncement(text), 500)
  }

  function change<F extends EmployeeField>(field: F, value: EmployeeInput[F]) {
    const next = { ...latest.current, [field]: value }
    latest.current = next
    touched.current.add(field)
    setValues(next)
    edit()
    setFormError(undefined)
    if (serverErrors[field]) setServerErrors((current) => ({ ...current, [field]: undefined }))
    // Errors already shown follow the value, and clear as soon as it is fixed.
    const affected = [field, ...(dependents[field] ?? [])].filter((key) => errors[key])
    if (!affected.length) return
    const found = issuesFor(next)
    setErrors((current) => ({ ...current, ...Object.fromEntries(affected.map((key) => [key, found[key]])) }))
    if (!found[field]) {
      window.clearTimeout(announceTimer.current)
      setAnnouncement("")
    }
  }

  /** Checks a field once someone has changed it and moves on, so nothing is flagged while it is being typed. */
  function blur(field: EmployeeField) {
    const date = dateFields.find((item) => item === field)
    if (!touched.current.has(field) && !(date && partial(date, latest.current))) return
    const message = issuesFor(latest.current)[field]
    if (message === errors[field]) return
    setErrors((current) => ({ ...current, [field]: message }))
    if (message) announce(`${fieldLabels[field]}：${message}`)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const found = issuesFor(latest.current)
    setErrors(found)
    setServerErrors({})
    setFormError(undefined)
    window.clearTimeout(announceTimer.current)
    setAnnouncement("")
    if (Object.values(found).some(Boolean)) {
      setFocusRequest((count) => count + 1)
      return
    }
    const problem = await save(normalizeEmployee(latest.current))
    if (!problem) return
    if (problem.field && shown(problem.field)) setServerErrors({ [problem.field]: problem.error })
    else setFormError(problem.error)
    setFocusRequest((count) => count + 1)
  }

  const error = (field: EmployeeField) => errors[field] ?? serverErrors[field]
  const invalid = (field: EmployeeField) => error(field) ? true : undefined
  const message = (field: EmployeeField) => {
    const text = error(field)
    return text && <FieldError match className={styles.fieldError}><ErrorMark />{text}</FieldError>
  }
  const label = (field: EmployeeField, required = false) =>
    <FieldLabel className={panel.label}>{fieldLabels[field]}{required && "（必填）"}</FieldLabel>
  // The region stays in the page so the reminder is announced when it appears.
  const reminder = (text: string, show: boolean) => (
    <div aria-live="polite">
      {show && <p className={styles.reminder}><Info size={18} aria-hidden="true" />{text}</p>}
    </div>
  )

  function textField(field: TextField, settings: {
    required?: boolean
    wide?: boolean
    hint?: ReactNode
    autoFocus?: boolean
    input?: InputSettings
    identifier?: boolean
  } = {}) {
    return (
      <Field name={field} invalid={invalid(field)} className={`${styles.formField} ${settings.wide ? styles.wide : ""}`}>
        {label(field, settings.required)}
        <Input className={draft.note} value={values[field] ?? ""} required={settings.required} autoFocus={settings.autoFocus}
          autoComplete="off" {...(settings.identifier ? { autoCorrect: "off", autoCapitalize: "characters", spellCheck: false } : {})}
          {...settings.input} onValueChange={(value) => change(field, value)} onBlur={() => blur(field)} />
        {settings.hint && <FieldDescription className={styles.fieldHint}>{settings.hint}</FieldDescription>}
        {message(field)}
      </Field>
    )
  }

  function dateField(field: DateField, settings: { required?: boolean; after?: ReactNode } = {}) {
    return (
      <Field name={field} invalid={invalid(field)} className={styles.formField} data-field={field}
        onBlur={(event: FocusEvent<HTMLElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) blur(field)
        }}>
        {label(field, settings.required)}
        <DateInput className={`${draft.note} ${styles.date}`} locale="zh-TW" value={values[field]} required={settings.required}
          onValueChange={(value) => change(field, value)} />
        {settings.after}
        {message(field)}
      </Field>
    )
  }

  function selectField(field: OptionField, items: Choice[], wide = false) {
    const value = values[field]
    return (
      <Field name={field} invalid={invalid(field)} className={`${styles.formField} ${wide ? styles.wide : ""}`}>
        {label(field, true)}
        <Select items={items} value={value === null ? null : String(value)} placeholder="請選擇" required presentation="auto"
          onValueChange={(next) => change(field, next === null ? null : Number(next))}>
          <SelectTrigger className={`${panel.trigger} ${styles.choice}`}>
            <SelectValue className={panel.triggerValue} />
            <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
            {items.map((item) => (
              <SelectItem className={`${panel.option} ${item.depth === undefined ? "" : styles.unitOption}`} key={item.value}
                value={item.value} label={item.label} style={{ "--depth": item.depth } as CSSProperties}>
                <span className={panel.value}>{item.text ?? item.label}</span>
                <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {message(field)}
      </Field>
    )
  }

  function radioField(field: "gender" | "employment" | "attendanceRequired", items: Choice[], value: string,
    pick: (value: string) => void, after?: ReactNode) {
    return (
      <Field name={field} invalid={invalid(field)} className={`${styles.formField} ${styles.wide}`}>
        {label(field, field !== "gender")}
        <RadioGroup className={shared.radioGroup} value={value} required={field !== "gender"} onValueChange={(next) => {
          const item = items.find((option) => option.value === next)
          if (item) pick(item.value)
        }}>
          {items.map((item) => (
            <label className={shared.radioOption} key={item.value}>
              <Radio value={item.value}><RadioIndicator /></Radio>
              <span className={shared.optionText}>{item.label}</span>
            </label>
          ))}
        </RadioGroup>
        {after}
        {message(field)}
      </Field>
    )
  }

  // Values only a system administrator may change are shown as text to everyone else.
  const fixed = (field: EmployeeField, value: ReactNode, note: string) => (
    <div className={styles.formField}>
      <p className={`${panel.label} ${styles.fixedLabel}`}>{fieldLabels[field]}</p>
      <p className={styles.fixedValue}>{value || <span className={styles.muted}>未填</span>}</p>
      <p className={styles.fieldHint}>{note}</p>
    </div>
  )

  const identityHint = creating ? "建立後只有系統管理者可以修改。" : undefined
  const noteLength = [...(values.note ?? "")].length

  return (
    <form ref={formRef} className={`${styles.detail} ${styles.form}`} onSubmit={submit} noValidate aria-busy={saving}>
      <div className={styles.formHead}>
        <DialogTitle className={draft.dialogTitle}>{record ? "編輯員工資料" : "新增員工"}</DialogTitle>
        <DialogDescription className={styles.headMeta}>
          {record ? <><span>{record.name}</span><span className={shared.number}>{record.employeeNo}</span></>
            : "填寫新員工的人事與聯絡資料。"}
        </DialogDescription>
        <p className={styles.fieldHint}>學歷、證照、主管職與打卡帳號不在此表單編輯。</p>
      </div>

      <div className={styles.formBody} inert={saving}>
        {formError && <p ref={formErrorRef} tabIndex={-1} className={`notice error ${styles.error}`} role="alert">
          <CircleAlert size={18} aria-hidden="true" />{formError}
        </p>}

        <FormSection title="基本資料">
          {identityLocked ? fixed("employeeNo", record?.employeeNo, "只有系統管理者可以修改。")
            : textField("employeeNo", { required: true, autoFocus: true, identifier: true,
              hint: <>1 個英文大寫字母加 3–9 位數字，例如 P001。{identityHint}</> })}
          {textField("name", { required: true, autoFocus: identityLocked })}
          {radioField("gender", genders, values.gender ?? "none", (next) => change("gender", next === "none" ? null : next))}
          {dateField("birthDate", { after: reminder(birthReminder, values.birthDate !== original.birthDate) })}
          {identityLocked ? fixed("nationalId", record?.nationalId, "只有系統管理者可以修改。")
            : textField("nationalId", { required: creating, identifier: true, hint: identityHint })}
        </FormSection>

        <FormSection title="任職">
          {selectField("unitId", unitChoices(options, record), true)}
          {selectField("jobDutyId", choices(options.jobDuties, record?.jobDutyId ?? null, record?.jobDuty ?? null))}
          {selectField("jobTitleId", choices(options.jobTitles, record?.jobTitleId ?? null, record?.jobTitle ?? null))}
          {selectField("employmentTypeId",
            choices(options.employmentTypes, record?.employmentTypeId ?? null, record?.employmentType ?? null))}
          {statusLocked ? fixed("employment", employmentLabels[original.employment ?? "active"], "不能變更自己的人事狀態。")
            : radioField("employment", statuses, values.employment ?? "", (next) => change("employment", next as Employment),
              reminder(statusReminder, values.employment !== original.employment))}
          {dateField("hireDate")}
          {values.employment === "resigned" && dateField("resignDate", { required: true })}
        </FormSection>

        <FormSection title="聯絡">
          {textField("mobilePhone", { hint: "09 開頭的 10 位數字。", input: { type: "tel", inputMode: "tel" } })}
          {textField("phoneArea", { hint: "例如 02。", input: { inputMode: "numeric" } })}
          {textField("phoneNumber", { input: { type: "tel", inputMode: "tel" } })}
          {textField("phoneExt", { input: { inputMode: "numeric" } })}
          {textField("email", { wide: true, input: { type: "email", inputMode: "email", autoCapitalize: "none" } })}
          {textField("addressCity")}
          {textField("addressDistrict")}
          {textField("addressDetail", { wide: true })}
        </FormSection>

        <FormSection title="出勤">
          {radioField("attendanceRequired", attendance, values.attendanceRequired ? "yes" : "no",
            (next) => change("attendanceRequired", next === "yes"))}
          {!values.attendanceRequired && textField("attendanceExceptionReason", { required: true, wide: true, hint: "最多 100 字。" })}
        </FormSection>

        <FormSection title="備註">
          <Field name="note" invalid={invalid("note")} className={`${styles.formField} ${styles.wide}`}>
            {label("note")}
            <Textarea className={`${draft.note} ${styles.textarea}`} value={values.note ?? ""} rows={3} autoResize
              onValueChange={(value) => change("note", value)} onBlur={() => blur("note")} />
            <FieldDescription className={styles.fieldHint}>{noteLength}/{noteLimit} 字。</FieldDescription>
            {message("note")}
          </Field>
        </FormSection>
      </div>

      <p className="sr-only" aria-live="polite">{announcement}</p>
      <div className={`${styles.detailFoot} ${styles.formFoot}`}>
        {dismissMessage && <p className={`notice error ${styles.dismiss}`} role="alert">{dismissMessage}</p>}
        {creating ? (
          <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={saving}>
            <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
          </DialogClose>
        ) : (
          <Button type="button" className={buttons.basic} data-tone="neutral" disabled={saving} focusableWhenDisabled onClick={cancel}>
            <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
          </Button>
        )}
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
          <Save size={18} aria-hidden="true" /><span>儲存</span>
        </Button>
      </div>
    </form>
  )
}

function FormSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      <div className={styles.formGrid}>{children}</div>
    </section>
  )
}

function ErrorMark() {
  return <><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span></>
}
