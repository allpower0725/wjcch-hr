"use client"

import { useEffect, useId, useRef, useState, type ComponentProps, type CSSProperties, type FocusEvent, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { DateInput } from "@ui-sdk/react/date-input"
import { DialogClose, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { Check, ChevronDown, CircleAlert, Info, Lock, Plus, Save, Trash2, TriangleAlert, X } from "lucide-react"
import { blankEmployee, employeeInput, employeeIssues, employmentLabels, issueKey, listLimit, managerLimit, managerRoleLabels,
  managerRolesFor, normalizeEmployee, punchAccountNotes, taipeiToday, unitLabels, type EducationInput, type EducationPart,
  type EmployeeField, type EmployeeInput, type EmployeeIssues, type EmployeeOption, type EmployeeOptions,
  type EmployeeRecord, type EmployeeSaveError, type Employment, type IssueKey, type LicenseInput, type LicensePart,
  type ManagerInput, type ManagerPart, type ManagerRole } from "../lib/employee-maintenance"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type Scalar = Exclude<EmployeeField, ListName>
type ListName = "education" | "licenses" | "managerRoles"
type TextField = "employeeNo" | "name" | "nationalId" | "mobilePhone" | "phoneArea" | "phoneNumber" | "phoneExt" | "email"
  | "addressCity" | "addressDistrict" | "addressDetail" | "attendanceExceptionReason" | "punchAccount" | "zkUserId"
type DateField = "birthDate" | "hireDate" | "resignDate"
type DateKey = DateField | `licenses.${number}.${"validFrom" | "validTo"}` | `managerRoles.${number}.${"start" | "end"}`
type OptionField = "unitId" | "jobDutyId" | "jobTitleId" | "employmentTypeId"
type Choice = { value: string; label: string; text?: string; depth?: number }
type InputSettings = Partial<Pick<ComponentProps<typeof Input>, "type" | "inputMode" | "autoCapitalize" | "enterKeyHint">>
// Rows carry a key of their own, so a row keeps its fields while the ones above it are removed.
type EducationRow = EducationInput & { key: number }
type LicenseRow = LicenseInput & { key: number }
type ManagerRow = ManagerInput & { key: number }
// Only a system administrator's form holds manager rows.
type FormValues = Omit<EmployeeInput, ListName> & { education: EducationRow[]; licenses: LicenseRow[]; managerRoles?: ManagerRow[] }

const fieldLabels: Record<Scalar, string> = {
  employeeNo: "員工編號", name: "姓名", gender: "性別", birthDate: "出生日期", nationalId: "身分證號", unitId: "單位",
  jobDutyId: "職務", jobTitleId: "職稱", employmentTypeId: "聘用類別", employment: "人事狀態", hireDate: "到職日",
  resignDate: "離職日", mobilePhone: "手機", phoneArea: "電話區碼", phoneNumber: "電話號碼", phoneExt: "院內分機",
  email: "電子郵件", addressCity: "縣市", addressDistrict: "鄉鎮市區", addressDetail: "地址", attendanceRequired: "需打卡",
  attendanceExceptionReason: "免打卡原因", punchAccount: "打卡帳號", zkUserId: "舊打卡編號", note: "備註",
}
const listLabels: Record<ListName, string> = { education: "學歷", licenses: "證照", managerRoles: "主管職" }
const listLimits: Record<ListName, number> = { education: listLimit, licenses: listLimit, managerRoles: managerLimit }
const partLabels: Record<EducationPart | LicensePart | ManagerPart, string> = {
  school: "學校", major: "科系", highest: "最高學歷", licenseTypeId: "證照種類", certificateNo: "證號", validFrom: "起日",
  validTo: "迄日", unitId: "單位", role: "角色", start: "起日", end: "迄日",
}

// A change to one of these can settle or raise the error shown on the fields listed with it.
const dependents: Partial<Record<Scalar, Scalar[]>> = {
  employment: ["resignDate"], hireDate: ["resignDate"], phoneArea: ["phoneNumber"], attendanceRequired: ["attendanceExceptionReason"],
}
const partialDate = "日期未填完整，請補齊或清空。"
const birthReminder = "出生日期用於 LINE 綁定時核對身分，請確認與證件相符。"
const statusReminder = "人事狀態會影響登入、排班名單與功能使用權。"
const managerReminder = "主管職儲存後，新送出的簽核、班表權限、功能使用權與可查看的資料範圍立即依新設定；已指派的簽核關卡不變。"

const genders: Choice[] = [{ value: "M", label: "男" }, { value: "F", label: "女" }]
const statuses = (Object.keys(employmentLabels) as Employment[]).map((value) => ({ value, label: employmentLabels[value] }))
const attendance: Choice[] = [{ value: "yes", label: "是" }, { value: "no", label: "否" }]

const sameInput = (left: EmployeeInput, right: EmployeeInput) =>
  JSON.stringify(normalizeEmployee(left)) === JSON.stringify(normalizeEmployee(right))

/** The list a row's key belongs to, and the row's position in it. */
function rowOf(key: string): { list: ListName; index: number; part: string } | undefined {
  const match = /^(education|licenses|managerRoles)\.(\d+)\.(\w+)$/.exec(key)
  return match ? { list: match[1] as ListName, index: Number(match[2]), part: match[3] } : undefined
}

function issueLabel(key: IssueKey) {
  const row = rowOf(key)
  if (!row) return fieldLabels[key as Scalar]
  return `第 ${row.index + 1} 筆${listLabels[row.list]}的${partLabels[row.part as EducationPart | LicensePart | ManagerPart]}`
}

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
 * The active units with their paths; a unit an assignment kept after it was retired stays listed as the database named
 * it.
 */
function managerUnitChoices(options: EmployeeOptions, record?: EmployeeRecord): Choice[] {
  const labels = unitLabels(options.units)
  const items: Choice[] = options.units.map((unit) => ({
    value: String(unit.id), label: labels.get(unit.id) ?? unit.name, text: unit.name, depth: unit.depth,
  }))
  for (const term of record?.managerRoles ?? []) {
    if (items.some((item) => item.value === String(term.unitId))) continue
    items.unshift({ value: String(term.unitId), label: `${term.unitPath}（已停用）`, depth: 0 })
  }
  return items
}

/** The roles the unit offers, and the row's own role in that unit when it was set before the current rules. */
function roleChoices(unitId: number | null, kept?: { unitId: number; role: ManagerRole }): Choice[] {
  const roles = managerRolesFor(unitId ?? 0)
  if (kept && kept.unitId === unitId && !roles.includes(kept.role)) roles.push(kept.role)
  return roles.map((role) => ({ value: role, label: managerRoleLabels[role] }))
}

/**
 * The control a person would type in or pick from first: the radio in the tab order, then any other control. A select
 * keeps its value in a hidden text area of its own, which is left out. A button stands for itself.
 */
function control(field: Element) {
  if (field instanceof HTMLButtonElement) return field
  return field.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? field.querySelector<HTMLElement>(
    ':is(input:not([type="hidden"]), textarea, button):not(:disabled, [tabindex="-1"], [aria-hidden="true"])')
}

export function EmployeeForm({ record, options, canEditIdentity, self, saving, dismissMessage, edit, dirtyChange, cancel, save }: {
  /** The employee being edited; nothing when adding one. */
  record?: EmployeeRecord
  options: EmployeeOptions
  /** Whether the viewer is a system administrator, who may change employee and ID numbers and their own unit. */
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
  const admin = options.admin
  const [original] = useState<FormValues>(() => {
    const start = record ? employeeInput(record, Boolean(admin)) : blankEmployee(Boolean(admin))
    return { ...start, education: start.education.map((row, key) => ({ ...row, key })),
      licenses: start.licenses.map((row, key) => ({ ...row, key })),
      managerRoles: start.managerRoles?.map((row, key) => ({ ...row, key })) }
  })
  const [values, setValues] = useState(original)
  // Changes can arrive faster than renders, as when two radios are picked in one go, so each builds on the latest.
  const latest = useRef(original)
  const nextKey = useRef(listLimit)
  const [errors, setErrors] = useState<EmployeeIssues>({})
  // Errors from the database, like a number already in use, stay until their field changes.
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
  const creating = !record
  const identityLocked = !creating && !canEditIdentity
  const statusLocked = !creating && self
  const unitLocked = !creating && self && !canEditIdentity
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

  useEffect(() => {
    if (!focusField) return
    // A row that was just added or removed is already in the page once the effect runs.
    const field = formRef.current?.querySelector(`[data-field="${focusField.key}"]`)
    ;(field && control(field))?.focus()
  }, [focusField])

  function dateValue(next: FormValues, key: DateKey) {
    const row = rowOf(key)
    if (!row) return next[key as DateField]
    if (row.list === "managerRoles") return next.managerRoles?.[row.index]?.[row.part as "start" | "end"]
    const license = next.licenses[row.index]
    return !license || (row.part === "validTo" && license.noExpiry) ? undefined : license[row.part as "validFrom" | "validTo"]
  }

  /** A date typed only in part reads as no date, so the input's own state tells it apart from an empty one. */
  function partial(key: DateKey, next: FormValues) {
    if (key === "resignDate" && next.employment !== "resigned") return false
    return dateValue(next, key) === null
      && Boolean(formRef.current?.querySelector(`[data-field="${key}"] [data-slot="date-input"]:not([data-empty])`))
  }

  function dateKeys(next: FormValues): DateKey[] {
    return ["birthDate", "hireDate", "resignDate",
      ...next.licenses.flatMap((_, index) => [`licenses.${index}.validFrom`, `licenses.${index}.validTo`] as const),
      ...(next.managerRoles ?? []).flatMap((_, index) => [`managerRoles.${index}.start`, `managerRoles.${index}.end`] as const)]
  }

  const check = (next: FormValues) => employeeIssues(normalizeEmployee(next),
    { creating, today: taipeiToday(), original, employeeId: record?.employeeId, admin })

  function issuesFor(next: FormValues) {
    const found = check(next)
    for (const key of dateKeys(next)) if (partial(key, next)) found[key] = partialDate
    return found
  }

  const shown = (key: IssueKey) => {
    const row = rowOf(key)
    if (row) {
      const license = row.list === "licenses" ? values.licenses[row.index] : undefined
      return row.index < (values[row.list]?.length ?? 0) && !(row.part === "validTo" && license?.noExpiry)
    }
    if (identityLocked && (key === "employeeNo" || key === "nationalId")) return false
    if (statusLocked && key === "employment") return false
    if (unitLocked && key === "unitId") return false
    if (key === "resignDate") return values.employment === "resigned"
    if (key === "attendanceExceptionReason") return !values.attendanceRequired
    return true
  }

  function announce(text: string) {
    window.clearTimeout(announceTimer.current)
    setAnnouncement("")
    // Wait until the screen reader has read the field that receives focus next.
    announceTimer.current = window.setTimeout(() => setAnnouncement(text), 500)
  }

  function commit(next: FormValues) {
    latest.current = next
    setValues(next)
    edit()
    setFormError(undefined)
  }

  /**
   * Checks the changed field as it is typed in, along with the fields that depend on it: within a list, every row,
   * since rows are compared with each other. A field nobody has touched yet stays quiet until the form is saved.
   */
  function update(next: FormValues, changed: IssueKey) {
    commit(next)
    touched.current.add(changed)
    setServerErrors((current) => current[changed] ? { ...current, [changed]: undefined } : current)
    const found = issuesFor(next)
    const list = rowOf(changed)?.list
    setErrors((current) => {
      const keys = new Set<string>([changed, ...(list ? [] : dependents[changed as Scalar] ?? [])])
      if (list) for (const key of [...Object.keys(current), ...touched.current]) if (rowOf(key)?.list === list) keys.add(key)
      const result: EmployeeIssues = { ...current }
      for (const key of keys as Set<IssueKey>) if (touched.current.has(key) || current[key]) result[key] = found[key]
      return result
    })
    if (!found[changed]) {
      announced.current.delete(changed)
      window.clearTimeout(announceTimer.current)
      setAnnouncement("")
    }
  }

  function change<F extends Scalar>(field: F, value: FormValues[F]) {
    update({ ...latest.current, [field]: value }, field)
  }

  function changeEducation(index: number, part: EducationPart, value: Partial<EducationInput>) {
    const current = latest.current
    // Only one row is the highest, so marking one clears the others.
    const education = current.education.map((row, at) => at === index ? { ...row, ...value }
      : value.highest ? { ...row, highest: false } : row)
    update({ ...current, education }, `education.${index}.${part}`)
  }

  function changeLicense(index: number, part: LicensePart, value: Partial<LicenseInput>) {
    const current = latest.current
    update({ ...current, licenses: current.licenses.map((row, at) => at === index ? { ...row, ...value } : row) },
      `licenses.${index}.${part}`)
  }

  /** A unit that does not offer the row's role clears it, so the role is chosen again. */
  function changeManager(index: number, part: ManagerPart, value: Partial<ManagerInput>) {
    const current = latest.current
    const managerRoles = (current.managerRoles ?? []).map((row, at) => {
      if (at !== index) return row
      const next = { ...row, ...value }
      const kept = original.managerRoles?.find((item) => item.id !== null && item.id === row.id)
      const offered = next.unitId === null || next.role === null
        || roleChoices(next.unitId, kept as { unitId: number; role: ManagerRole } | undefined)
          .some((choice) => choice.value === next.role)
      return offered ? next : { ...next, role: null }
    })
    update({ ...current, managerRoles }, `managerRoles.${index}.${part}`)
  }

  const blankRows = {
    education: () => ({ id: null, school: null, major: null, highest: false }),
    licenses: () => ({ id: null, licenseTypeId: null, certificateNo: null, validFrom: null, validTo: null, noExpiry: false }),
    managerRoles: () => ({ id: null, unitId: null, role: null, start: null, end: null }),
  }
  const firstParts: Record<ListName, string> = { education: "school", licenses: "licenseTypeId", managerRoles: "unitId" }

  function addRow(list: ListName) {
    const current = latest.current
    const rows = [...(current[list] ?? []), { key: nextKey.current++, ...blankRows[list]() }]
    commit({ ...current, [list]: rows })
    setFocusField({ key: `${list}.${rows.length - 1}.${firstParts[list]}` })
  }

  /** Rows below the removed one move up, and so do their errors. */
  function removeRow(list: ListName, index: number) {
    const current = latest.current
    const next: FormValues = { ...current, [list]: (current[list] ?? []).filter((_, at) => at !== index) }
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
    // The page still shows the old rows, so a date typed in part keeps its error until it is touched again.
    const found = check(next)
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

  /** Announces the field's problem once someone has changed it and moves on. */
  function blur(key: IssueKey) {
    const date = key === "birthDate" || key === "hireDate" || key === "resignDate" || /\.(validFrom|validTo|start|end)$/.test(key)
    if (!touched.current.has(key) && !(date && partial(key as DateKey, latest.current))) return
    const message = issuesFor(latest.current)[key]
    if (message !== errors[key]) setErrors((current) => ({ ...current, [key]: message }))
    if (!message) {
      announced.current.delete(key)
      // What the devices know about a new account is read out once the account is typed in.
      const notes = key === "punchAccount" ? accountNotes().filter((note) => note.tone === "warning") : []
      const text = notes.map((note) => note.text).join("")
      if (text && announced.current.get("punchAccount.notes") !== text) {
        announced.current.set("punchAccount.notes", text)
        announce(`${fieldLabels.punchAccount}：${text}`)
      }
    } else if (announced.current.get(key) !== message) {
      announced.current.set(key, message)
      announce(`${issueLabel(key)}：${message}`)
    }
  }

  /** Notes on the account in the form, once it is a valid one; nothing for the account the record already has. */
  function accountNotes() {
    const current = normalizeEmployee(latest.current)
    if (!admin || current.punchAccount === normalizeEmployee(original).punchAccount) return []
    return punchAccountNotes(current.punchAccount ?? null, current, admin)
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
    const key = issueKey(problem)
    if (key && shown(key)) setServerErrors({ [key]: problem.error })
    else setFormError(problem.error)
    setFocusRequest((count) => count + 1)
  }

  const error = (key: IssueKey) => errors[key] ?? serverErrors[key]
  const invalid = (key: IssueKey) => error(key) ? true : undefined
  const message = (key: IssueKey) => {
    const text = error(key)
    return text && <FieldError match className={styles.fieldError}><ErrorMark />{text}</FieldError>
  }
  const label = (text: string, required = false, hidden = false) => (
    <FieldLabel className={`${panel.label} ${styles.fieldLabel} ${hidden ? "sr-only" : ""}`}>
      {text}{required && <span className="required-mark" aria-hidden="true">*</span>}
    </FieldLabel>
  )
  // The region stays in the page so the reminder is announced when it appears.
  const reminder = (text: string, show: boolean) => (
    <div aria-live="polite">
      {show && <p className={styles.reminder}><Info size={18} aria-hidden="true" />{text}</p>}
    </div>
  )

  function textInput(key: IssueKey, text: string, value: string | null, onChange: (value: string) => void, settings: {
    required?: boolean
    wide?: boolean
    placeholder?: string
    autoFocus?: boolean
    input?: InputSettings
    identifier?: boolean
    area?: string
    after?: ReactNode
  } = {}) {
    return (
      <Field name={key} invalid={invalid(key)} data-field={key} style={settings.area ? { gridArea: settings.area } : undefined}
        className={`${styles.formField} ${settings.wide ? styles.wide : ""}`}>
        {label(text, settings.required)}
        <Input className={draft.note} value={value ?? ""} required={settings.required} autoFocus={settings.autoFocus}
          placeholder={settings.placeholder} autoComplete="off"
          {...(settings.identifier ? { autoCorrect: "off", autoCapitalize: "characters", spellCheck: false } : {})}
          {...settings.input} onValueChange={onChange} onBlur={() => blur(key)} />
        {settings.after}
        {message(key)}
      </Field>
    )
  }

  const textField = (field: TextField, settings: Parameters<typeof textInput>[4] = {}) =>
    textInput(field, fieldLabels[field], values[field] ?? null, (value) => change(field, value), settings)

  function dateInput(key: DateKey, text: string, value: string | null, onChange: (value: string | null) => void,
    settings: { required?: boolean; disabled?: boolean; after?: ReactNode; area?: string } = {}) {
    return (
      <Field name={key} invalid={invalid(key)} className={styles.formField} data-field={key}
        style={settings.area ? { gridArea: settings.area } : undefined}
        onBlur={(event: FocusEvent<HTMLElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) blur(key)
        }}>
        {label(text, settings.required)}
        <DateInput className={`${draft.note} ${styles.date}`} locale="zh-TW" value={value} required={settings.required}
          disabled={settings.disabled} onValueChange={onChange} />
        {settings.after}
        {message(key)}
      </Field>
    )
  }

  const dateField = (field: DateField, settings: Parameters<typeof dateInput>[4] = {}) =>
    dateInput(field, fieldLabels[field], values[field], (value) => change(field, value), settings)

  function selectInput(key: IssueKey, text: string, items: Choice[], value: number | null,
    onChange: (value: number | null) => void, settings: { wide?: boolean; area?: string } = {}) {
    return (
      <Field name={key} invalid={invalid(key)} data-field={key} style={settings.area ? { gridArea: settings.area } : undefined}
        className={`${styles.formField} ${settings.wide ? styles.wide : ""}`}>
        {label(text, true)}
        <Select items={items} value={value === null ? null : String(value)} placeholder="請選擇" required presentation="auto"
          onValueChange={(next) => onChange(next === null ? null : Number(next))}>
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
        {message(key)}
      </Field>
    )
  }

  const selectField = (field: OptionField, items: Choice[], wide = false) =>
    selectInput(field, fieldLabels[field], items, values[field], (value) => change(field, value), { wide })

  function radioInput(key: IssueKey, text: string, items: Choice[], value: string | null, pick: (value: string) => void,
    settings: { wide?: boolean; after?: ReactNode; area?: string } = {}) {
    return (
      <Field name={key} invalid={invalid(key)} data-field={key} style={settings.area ? { gridArea: settings.area } : undefined}
        className={`${styles.formField} ${settings.wide ? styles.wide : ""}`}>
        {label(text, true)}
        <RadioGroup className={shared.radioGroup} value={value} required onValueChange={(next) => {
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
        {settings.after}
        {message(key)}
      </Field>
    )
  }

  const radioField = (field: "gender" | "employment" | "attendanceRequired", items: Choice[], value: string | null,
    pick: (value: string) => void, settings: { wide?: boolean; after?: ReactNode } = {}) =>
    radioInput(field, fieldLabels[field], items, value, pick, settings)

  // Values the viewer may not change read as text in a box the size of a field, with the reason for screen readers.
  const fixed = (field: Scalar, value: ReactNode, reason: string, wide = false) => (
    <div className={`${styles.formField} ${wide ? styles.wide : ""}`} role="group" aria-labelledby={`fixed-${field}`}>
      <p id={`fixed-${field}`} className={`${panel.label} ${styles.fieldLabel}`}>{fieldLabels[field]}</p>
      <p className={styles.fixed}>
        <span className={styles.fixedValue}>{value || <span className={styles.muted}>未填</span>}</span>
        <Lock size={16} aria-hidden="true" /><span className="sr-only">（{reason}）</span>
      </p>
    </div>
  )

  const removeButton = (list: ListName, index: number) => (
    <Button type="button" className={`${buttons.basic} ${styles.remove}`} data-tone="danger" style={{ gridArea: "remove" }}
      onClick={() => removeRow(list, index)}>
      <Trash2 size={18} aria-hidden="true" /><span className="sr-only">移除第 {index + 1} 筆{listLabels[list]}</span>
    </Button>
  )

  const addButton = (list: ListName) => (values[list]?.length ?? 0) < listLimits[list] && (
    <Button type="button" className={`${buttons.basic} ${styles.add}`} data-tone="neutral" data-field={`${list}.add`}
      onClick={() => addRow(list)}>
      <Plus size={18} aria-hidden="true" /><span>新增{listLabels[list]}</span>
    </Button>
  )

  /**
   * Under the punch account: what the devices list for a new valid account, or, while it is left empty, that the active
   * devices hold different accounts that stay until one is typed in.
   */
  function accountDescription() {
    if (error("punchAccount")) return
    const different = [...new Set((record?.punchAccounts ?? []).filter((item) => item.active).map((item) => item.deviceUserNo))]
    const notes = accountNotes()
    if (!notes.length && !values.punchAccount?.trim() && different.length > 1) {
      notes.push({ tone: "info", text: `各卡機的帳號不同（${different.join("、")}），留空維持現狀，填入後統一為同一個帳號。` })
    }
    if (!notes.length) return
    return (
      <FieldDescription render={<div />} className={styles.accountNotes}>
        {notes.map((note) => (
          <p key={note.text} className={note.tone === "warning" ? styles.reminder : styles.accountInfo}>
            {note.tone === "warning" ? <TriangleAlert size={18} aria-hidden="true" /> : <Info size={18} aria-hidden="true" />}
            {note.text}
          </p>
        ))}
      </FieldDescription>
    )
  }

  return (
    <form ref={formRef} className={`${styles.detail} ${styles.form}`} onSubmit={submit} noValidate aria-busy={saving}>
      <DialogTitle className={`${draft.dialogTitle} ${styles.formTitle}`}>{record ? "編輯員工資料" : "新增員工"}</DialogTitle>

      <div className={styles.formBody} inert={saving}>
        {formError && <p ref={formErrorRef} tabIndex={-1} className={`notice error ${styles.error}`} role="alert">
          <CircleAlert size={18} aria-hidden="true" />{formError}
        </p>}

        <FormSection title="基本資料">
          {identityLocked ? fixed("employeeNo", record?.employeeNo, "只有系統管理者可以修改")
            : textField("employeeNo", { required: true, autoFocus: true, identifier: true, placeholder: "例如 P001" })}
          {textField("name", { required: true, autoFocus: identityLocked })}
          {identityLocked ? fixed("nationalId", record?.nationalId, "只有系統管理者可以修改")
            : textField("nationalId", { required: creating || original.nationalId !== null, identifier: true,
              placeholder: "例如 A123456789" })}
          {dateField("birthDate", { after: reminder(birthReminder, values.birthDate !== original.birthDate) })}
          {radioField("gender", genders, values.gender, (next) => change("gender", next))}
        </FormSection>

        <FormSection title="任職">
          {unitLocked ? fixed("unitId", record?.unitPath, "不能變更自己的單位", true)
            : selectField("unitId", unitChoices(options, record), true)}
          {selectField("jobDutyId", choices(options.jobDuties, record?.jobDutyId ?? null, record?.jobDuty ?? null))}
          {selectField("jobTitleId", choices(options.jobTitles, record?.jobTitleId ?? null, record?.jobTitle ?? null))}
          {selectField("employmentTypeId",
            choices(options.employmentTypes, record?.employmentTypeId ?? null, record?.employmentType ?? null))}
          {dateField("hireDate")}
          {statusLocked ? fixed("employment", employmentLabels[original.employment ?? "active"], "不能變更自己的人事狀態")
            : radioField("employment", statuses, values.employment, (next) => change("employment", next as Employment),
              { wide: true, after: reminder(statusReminder, values.employment !== original.employment) })}
          {values.employment === "resigned" && dateField("resignDate", { required: true })}
        </FormSection>

        {values.managerRoles && <FormSection title="主管職" list>
          {values.managerRoles.map((row, index) => {
            const stored = record?.managerRoles.find((item) => item.id === row.id)
            return (
              <FieldSet key={row.key} className={styles.entry} data-kind="manager">
                <FieldLegend className="sr-only">第 {index + 1} 筆主管職</FieldLegend>
                {selectInput(`managerRoles.${index}.unitId`, "單位", managerUnitChoices(options, record), row.unitId,
                  (value) => changeManager(index, "unitId", { unitId: value }), { area: "unit" })}
                {radioInput(`managerRoles.${index}.role`, "角色", roleChoices(row.unitId, stored), row.role,
                  (value) => changeManager(index, "role", { role: value as ManagerRole }), { area: "role" })}
                {dateInput(`managerRoles.${index}.start`, "起日", row.start,
                  (value) => changeManager(index, "start", { start: value }), { area: "from" })}
                {dateInput(`managerRoles.${index}.end`, "迄日", row.end,
                  (value) => changeManager(index, "end", { end: value }), { area: "to" })}
                {stored?.inPolicy ? <p className={styles.entryNote} style={{ gridArea: "note" }}>
                  <Lock size={16} aria-hidden="true" />院級簽核設定使用這筆主管職，要結束時請填迄日。
                </p> : removeButton("managerRoles", index)}
              </FieldSet>
            )
          })}
          {addButton("managerRoles")}
          {reminder(managerReminder, JSON.stringify(normalizeEmployee(values).managerRoles)
            !== JSON.stringify(normalizeEmployee(original).managerRoles))}
        </FormSection>}

        <FormSection title="聯絡">
          {textField("mobilePhone", { placeholder: "0912345678", input: { type: "tel", inputMode: "tel" } })}
          {textField("phoneExt", { placeholder: "例如 123", input: { inputMode: "numeric" } })}
          {textField("phoneArea", { placeholder: "例如 04", input: { inputMode: "numeric" } })}
          {textField("phoneNumber", { placeholder: "例如 23380000", input: { type: "tel", inputMode: "tel" } })}
          {textField("email", { wide: true, placeholder: "name@example.com",
            input: { type: "email", inputMode: "email", autoCapitalize: "none" } })}
          {textField("addressCity", { placeholder: "例如 臺中市" })}
          {textField("addressDistrict", { placeholder: "例如 烏日區" })}
          {textField("addressDetail", { wide: true, placeholder: "路名與門牌" })}
        </FormSection>

        <FormSection title="出勤">
          {radioField("attendanceRequired", attendance, values.attendanceRequired ? "yes" : "no",
            (next) => change("attendanceRequired", next === "yes"))}
          {!values.attendanceRequired && textField("attendanceExceptionReason", { required: true, placeholder: "最多 100 字" })}
          {admin && textField("punchAccount", { placeholder: "1–24 位數字", identifier: true,
            input: { inputMode: "numeric", autoCapitalize: "none" }, after: accountDescription() })}
          {admin && textField("zkUserId", { placeholder: "1–9 位數字", identifier: true,
            input: { inputMode: "numeric", autoCapitalize: "none" } })}
        </FormSection>

        <FormSection title="學歷" list>
          {values.education.map((row, index) => (
            <FieldSet key={row.key} className={styles.entry} data-kind="education">
              <FieldLegend className="sr-only">第 {index + 1} 筆學歷</FieldLegend>
              {textInput(`education.${index}.school`, "學校", row.school,
                (value) => changeEducation(index, "school", { school: value }),
                { required: true, placeholder: "例如 中臺科技大學", area: "school" })}
              {textInput(`education.${index}.major`, "科系", row.major,
                (value) => changeEducation(index, "major", { major: value }), { placeholder: "例如 護理系", area: "major" })}
              <label className={`${shared.radioOption} ${styles.toggle}`} style={{ gridArea: "toggle" }}>
                <Checkbox checked={row.highest} onCheckedChange={(checked) =>
                  changeEducation(index, "highest", { highest: checked === true })}>
                  <CheckboxIndicator><Check size={14} aria-hidden="true" /></CheckboxIndicator>
                </Checkbox>
                <span className={shared.optionText}>最高學歷</span>
              </label>
              {removeButton("education", index)}
              {error(`education.${index}.highest`) && <p className={styles.fieldError} style={{ gridArea: "note" }}>
                <ErrorMark />{error(`education.${index}.highest`)}
              </p>}
            </FieldSet>
          ))}
          {addButton("education")}
        </FormSection>

        <FormSection title="證照" list>
          {values.licenses.map((row, index) => {
            const stored = record?.licenses.find((item) => item.id === row.id)
            return (
              <FieldSet key={row.key} className={styles.entry} data-kind="license">
                <FieldLegend className="sr-only">第 {index + 1} 筆證照</FieldLegend>
                {selectInput(`licenses.${index}.licenseTypeId`, "證照種類",
                  choices(options.licenseTypes, stored?.licenseTypeId ?? null, stored?.name ?? null), row.licenseTypeId,
                  (value) => changeLicense(index, "licenseTypeId", { licenseTypeId: value }), { area: "type" })}
                {textInput(`licenses.${index}.certificateNo`, "證號", row.certificateNo,
                  (value) => changeLicense(index, "certificateNo", { certificateNo: value }),
                  { placeholder: "證書上的字號", identifier: true, area: "number" })}
                {removeButton("licenses", index)}
                {dateInput(`licenses.${index}.validFrom`, "起日", row.validFrom,
                  (value) => changeLicense(index, "validFrom", { validFrom: value }), { area: "from" })}
                {dateInput(`licenses.${index}.validTo`, "迄日", row.noExpiry ? null : row.validTo,
                  (value) => changeLicense(index, "validTo", { validTo: value }), { disabled: row.noExpiry, area: "to" })}
                <label className={`${shared.radioOption} ${styles.toggle}`} style={{ gridArea: "toggle" }}>
                  <Checkbox checked={row.noExpiry} onCheckedChange={(checked) =>
                    changeLicense(index, "validTo", { noExpiry: checked === true })}>
                    <CheckboxIndicator><Check size={14} aria-hidden="true" /></CheckboxIndicator>
                  </Checkbox>
                  <span className={shared.optionText}>永久有效</span>
                </label>
              </FieldSet>
            )
          })}
          {addButton("licenses")}
        </FormSection>

        <FormSection title="備註">
          <Field name="note" invalid={invalid("note")} data-field="note" className={`${styles.formField} ${styles.wide}`}>
            {label(fieldLabels.note, false, true)}
            <Textarea className={`${draft.note} ${styles.textarea}`} value={values.note ?? ""} rows={2} autoResize
              placeholder="最多 1000 字" onValueChange={(value) => change("note", value)} onBlur={() => blur("note")} />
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

/** A section's title runs down the side on a wide form and sits in a band above its fields on a narrow one. */
function FormSection({ title, list = false, children }: { title: string; list?: boolean; children: ReactNode }) {
  const id = useId()
  return (
    <section className={styles.formSection} aria-labelledby={id}>
      <h3 id={id} className={styles.rail}>{title}</h3>
      <div className={list ? styles.entries : styles.formGrid}>{children}</div>
    </section>
  )
}

function ErrorMark() {
  return <><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span></>
}
