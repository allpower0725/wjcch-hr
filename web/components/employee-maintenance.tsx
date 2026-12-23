"use client"

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useRouter } from "next/navigation"
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, Eye, Pencil, UserPlus, UserRound, X } from "lucide-react"
import { avatarSource, changeLines, employeeDate, employeeTime, employmentLabels, filterEmployees, genderLabels, licensePeriod,
  licenseStatusLabels, managerRoleLabels, managerTerm, missingIdentity, phoneText, punchAccountLines, statusCounts, statusFilters,
  type EmployeeChange, type EmployeeDetailResult, type EmployeeInput, type EmployeeLicense, type EmployeeOverview,
  type EmployeeRecord, type EmployeeSaveError, type EmployeeSaveRequest, type EmployeeSaveResult, type EmployeeSummary,
  type OpeningRequest, type StatusFilter } from "../lib/employee-maintenance"
import { formatLeaveDuration, formatLeaveHours, type AnnualLeaveBalance, type CompLeaveBalance } from "../lib/leave-request"
import { AnnualOpeningForm, CompOpeningForm } from "./leave-opening"
import { EmployeeForm } from "./employee-form"
import { LoadingFeedback } from "./loading-state"
import { UnitSelect } from "./unit-select"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type Person = Pick<EmployeeSummary, "employeeId" | "employeeNo" | "name" | "avatarUrl">
/** The opening balance being set: 特休 or 補休. */
type Opening = "annual" | "comp"
const openings = {
  annual: { name: "特休起始餘額", url: "/api/employees/annual-leave", Form: AnnualOpeningForm },
  comp: { name: "補休起始餘額", url: "/api/employees/comp-leave", Form: CompOpeningForm },
}
/** The dialog shows a record, or the form that adds an employee or edits the record it came from. */
type View =
  | { kind: "detail"; person: Person; result: EmployeeDetailResult; notice?: string; focus?: "notice" | "edit" | Opening }
  | { kind: "form"; key: number; record?: EmployeeRecord }
  | { kind: Opening; key: number; record: EmployeeRecord }

const unavailable = { status: 503, error: "暫時無法讀取這位員工的資料，請稍後再試。" }
const unsaved = { status: 503, error: "無法確認員工資料是否已儲存，請關閉後重新開啟查看，再決定是否重試。" }
const unsavedChanges = "有未儲存的變更。請儲存，或使用「放棄變更」。"

async function post<T extends object>(body: object, fallback: { status: number; error: string },
  url = "/api/employees"): Promise<T | EmployeeSaveError> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const result: T | { error?: unknown; field?: EmployeeSaveError["field"]; index?: unknown; part?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") {
      const { field, index, part } = result
      return { status: response.status, error: result.error, ...(field ? { field } : {}),
        ...(typeof index === "number" ? { index } : {}), ...(typeof part === "string" ? { part } : {}) }
    }
    return response.ok && "employee" in result ? result as T : fallback
  } catch {
    return fallback
  }
}

const readDetail = (employeeId: number) =>
  post<{ employee: EmployeeRecord }>({ action: "detail", employeeId }, unavailable) as Promise<EmployeeDetailResult>
const sendSave = (request: EmployeeSaveRequest) => post<{ employee: EmployeeRecord }>(request, unsaved) as Promise<EmployeeSaveResult>
const sendOpening = (opening: Opening, request: OpeningRequest) => post<{ employee: EmployeeRecord }>(request,
  { status: 503, error: `無法確認${openings[opening].name}是否已儲存，請關閉後重新開啟查看，再決定是否重試。` },
  openings[opening].url) as Promise<EmployeeSaveResult>

/** Where a link opens the list: an employee's record, or a search across every status. */
type Start = { employeeId?: number; query?: string }

export function EmployeeMaintenance({ initial, start = {} }: { initial: EmployeeOverview; start?: Start }) {
  const { employees, units, options, canEditIdentity, viewerId } = initial
  const router = useRouter()
  const linked = start.employeeId === undefined ? undefined : employees.find((person) => person.employeeId === start.employeeId)
  const [query, setQuery] = useState(linked?.employeeNo ?? start.query ?? "")
  const [unitId, setUnitId] = useState<number | null>(null)
  const [status, setStatus] = useState<StatusFilter>(linked || start.query ? "all" : "active")
  const [pending, setPending] = useState<string>()
  const [open, setOpen] = useState(false)
  // Keeps the dialog's content while it animates closed.
  const [view, setView] = useState<View>()
  const [dirty, setDirty] = useState(false)
  const [dismissMessage, setDismissMessage] = useState("")
  const invoker = useRef<HTMLElement | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const request = useRef(0)
  const formKey = useRef(0)
  const started = useRef(false)
  const busy = pending !== undefined
  const editing = view !== undefined && view.kind !== "detail"
  const openingView = view?.kind === "annual" || view?.kind === "comp" ? view : undefined
  const OpeningForm = openingView && openings[openingView.kind].Form

  const visible = filterEmployees(employees, units, { query, unitId, status })
  const counts = statusCounts(employees, units, { query, unitId })
  const clearDismiss = useCallback(() => setDismissMessage(""), [])

  function remember() {
    // The dialog has no trigger part, so remember the button that opened it for focus on close.
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }

  async function show(person: EmployeeSummary, fromLink = false) {
    // A record opened from a link has no button to return to, so focus falls back to the add button.
    if (fromLink) invoker.current = null
    else remember()
    const current = ++request.current
    setPending("正在讀取員工資料…")
    const result = await readDetail(person.employeeId)
    if (current !== request.current) return
    setPending(undefined)
    setView({ kind: "detail", person, result })
    setOpen(true)
  }

  // Opens the linked record once, then drops it from the address so reloading or saving does not open it again.
  useEffect(() => {
    if (started.current || start.employeeId === undefined) return
    started.current = true
    const url = new URL(window.location.href)
    url.searchParams.delete("employee")
    window.history.replaceState(null, "", url)
    if (linked) void show(linked, true)
  })

  function openForm(record?: EmployeeRecord) {
    if (!record) remember()
    formKey.current += 1
    setDirty(false)
    setDismissMessage("")
    setView({ kind: "form", key: formKey.current, record })
    setOpen(true)
  }

  function leaveForm(record: EmployeeRecord, focus: "edit" | Opening = "edit") {
    setDirty(false)
    setDismissMessage("")
    setView({ kind: "detail", person: record, result: { employee: record }, focus })
  }

  function openOpening(opening: Opening, record: EmployeeRecord) {
    formKey.current += 1
    setDirty(false)
    setDismissMessage("")
    setView({ kind: opening, key: formKey.current, record })
  }

  async function saveOpening(opening: Opening, record: EmployeeRecord, request: Omit<OpeningRequest, "employeeId">) {
    setPending(`正在儲存${openings[opening].name}…`)
    const result = await sendOpening(opening, { employeeId: record.employeeId, ...request })
    setPending(undefined)
    if ("error" in result) return result
    setDirty(false)
    setDismissMessage("")
    setView({ kind: "detail", person: result.employee, result, notice: `已儲存${openings[opening].name}。`, focus: "notice" })
  }

  async function save(record: EmployeeRecord | undefined, employee: EmployeeInput) {
    setPending(record ? "正在儲存員工資料…" : "正在新增員工…")
    const result = await sendSave({
      action: "save", employeeId: record?.employeeId ?? null, updatedAt: record?.updatedAt ?? null, employee,
    })
    setPending(undefined)
    if ("error" in result) return result
    setDirty(false)
    setDismissMessage("")
    setView({ kind: "detail", person: result.employee, result, notice: record ? "已儲存。" : "已新增員工。", focus: "notice" })
    // The list comes from the server, so read it again for the new values.
    router.refresh()
  }

  return (
    <div className={shared.layout}>
      <LoadingFeedback message={pending} />
      <search className={`${panel.panel} ${styles.controls}`} aria-label="篩選員工">
        <Field className={styles.filter}>
          <FieldLabel className={styles.filterLabel}>搜尋員工</FieldLabel>
          <Input className={`${draft.note} ${shared.search}`} type="search" name="q" value={query} placeholder="輸入姓名或員工編號"
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
            onValueChange={setQuery} />
        </Field>
        <UnitSelect units={units} value={unitId} change={setUnitId} />
        <StatusSelect value={status} counts={counts} change={setStatus} />
      </search>

      <div className={styles.listHead}>
        <p className={shared.resultCount} role="status">共 {visible.length} 人</p>
        <Button ref={addButton} className={buttons.basic} data-tone="primary" disabled={busy} focusableWhenDisabled
          onClick={() => openForm()}>
          <UserPlus size={18} aria-hidden="true" /><span>新增員工</span>
        </Button>
      </div>
      {visible.length ? (
        <ul className={styles.rows}>
          {visible.map((person) => (
            <EmployeeRow key={person.employeeId} person={person} busy={busy} view={() => void show(person)} />
          ))}
        </ul>
      ) : <p className={shared.empty}>沒有符合條件的員工。</p>}

      <Dialog open={open} presentation="auto" dismissible={!busy && !(editing && dirty)}
        onDismissAttempt={() => { if (editing && !busy) setDismissMessage(unsavedChanges) }}
        onOpenChange={(next) => { if (!next && !busy) setOpen(false) }}>
        <DialogContent className={`${draft.dialog} ${styles.dialog}`} finalFocus={() =>
          (invoker.current?.isConnected ? invoker.current : null) ?? addButton.current}>
          {view?.kind === "detail" && <DetailView key={view.person.employeeId} view={view} busy={busy}
            edit={(record) => openForm(record)}
            setOpening={view.person.employeeId !== viewerId || canEditIdentity ? openOpening : undefined} />}
          {openingView && OpeningForm && <OpeningForm key={openingView.key} record={openingView.record} saving={busy}
            dismissMessage={dismissMessage} edit={clearDismiss} dirtyChange={setDirty}
            cancel={() => leaveForm(openingView.record, openingView.kind)}
            save={(request) => saveOpening(openingView.kind, openingView.record, request)} />}
          {view?.kind === "form" && <EmployeeForm key={view.key} record={view.record} options={options}
            canEditIdentity={canEditIdentity} self={view.record?.employeeId === viewerId} saving={busy}
            dismissMessage={dismissMessage} edit={clearDismiss} dirtyChange={setDirty}
            cancel={() => { if (view.record) leaveForm(view.record) }}
            save={(employee) => save(view.record, employee)} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function StatusSelect({ value, counts, change }: {
  value: StatusFilter
  counts: Record<StatusFilter, number>
  change(status: StatusFilter): void
}) {
  const items = statusFilters.map((item) => ({ value: item.value, label: item.label }))
  const selected = items.find((item) => item.value === value)
  return (
    <Select items={items} value={value} presentation="auto" onValueChange={(next) => {
      const option = statusFilters.find((item) => item.value === next)
      if (option) change(option.value)
    }}>
      <div className={styles.filter}>
        <SelectLabel className={styles.filterLabel}>人事狀態</SelectLabel>
        <SelectTrigger className={panel.trigger}>
          <SelectValue className={panel.triggerValue}>{() => selected?.label}</SelectValue>
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
      </div>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => (
          <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
            <span className={`${panel.value} ${styles.optionText}`}>{item.label}</span>
            <span className={panel.count}>{counts[item.value]}<span className="sr-only">人</span></span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// The person's name always sits beside the picture, so the picture itself is decorative.
function EmployeeAvatar({ url, large = false }: { url: string | null; large?: boolean }) {
  const source = avatarSource(url)
  return (
    <Avatar className={styles.avatar} data-size={large ? "large" : undefined}>
      {source && <AvatarImage className={styles.avatarImage} src={source} alt="" referrerPolicy="no-referrer"
        loading={large ? undefined : "lazy"} />}
      <AvatarFallback className={styles.avatarFallback} aria-hidden="true">
        <UserRound size={large ? 40 : 24} aria-hidden="true" />
      </AvatarFallback>
    </Avatar>
  )
}

function StatusBadge({ employment }: { employment: EmployeeSummary["employment"] }) {
  return <span className={styles.status} data-employment={employment}>{employmentLabels[employment]}</span>
}

function EmployeeRow({ person, busy, view }: { person: EmployeeSummary; busy: boolean; view(): void }) {
  const missing = missingIdentity(person)
  const role = [person.jobDuty, person.jobTitle].filter(Boolean).join("・")
  const hired = employeeDate(person.hireDate)
  return (
    <li className={styles.row}>
      <EmployeeAvatar url={person.avatarUrl} />
      <div className={styles.cells}>
        <span className={styles.who}><span className={styles.name}>{person.name}</span>
          <span className={shared.number}>{person.employeeNo}</span></span>
        <span className={styles.muted}>{person.unit ?? "未設定單位"}</span>
        <span>{role || <span className={styles.muted}>未設定職務・職稱</span>}</span>
        <span className={styles.muted}>{person.employmentType ?? "未設定聘用類別"}</span>
        <span><StatusBadge employment={person.employment} /></span>
        <span className={styles.muted}>{hired ? <>到職 <time dateTime={person.hireDate!}>{hired}</time></> : "未填到職日"}</span>
        <span>{missing.length > 0 && (
          <span className={styles.warning}><CircleAlert size={16} aria-hidden="true" />缺{missing.join("、")}</span>
        )}</span>
      </div>
      <Button className={buttons.basic} data-tone="primary" disabled={busy} focusableWhenDisabled onClick={view}>
        <Eye size={18} aria-hidden="true" /><span>查看<span className="sr-only">：{person.name}（{person.employeeNo}）</span></span>
      </Button>
    </li>
  )
}

function DetailView({ view, busy, edit, setOpening }: {
  view: Extract<View, { kind: "detail" }>
  busy: boolean
  edit(record: EmployeeRecord): void
  /** Nothing when the viewer may not set this employee's balances: their own, unless they are a system administrator. */
  setOpening?(opening: Opening, record: EmployeeRecord): void
}) {
  const { person, result, notice, focus } = view
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const editRef = useRef<HTMLButtonElement>(null)
  const annualRef = useRef<HTMLButtonElement>(null)
  const compRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    // Leaving the form removes the focused control, so focus goes to what replaced it.
    const target = focus === "notice" ? noticeRef.current : focus === "edit" ? editRef.current
      : focus === "annual" ? annualRef.current : focus === "comp" ? compRef.current : null
    const frame = requestAnimationFrame(() => target?.focus())
    return () => cancelAnimationFrame(frame)
  }, [focus])

  if ("error" in result) return (
    <div className={styles.detail}>
      <div className={styles.detailHead}>
        <EmployeeAvatar url={person.avatarUrl} large />
        <div className={styles.headText}>
          <DialogTitle className={draft.dialogTitle}>{person.name}</DialogTitle>
          <DialogDescription className={styles.headMeta}><span className={shared.number}>{person.employeeNo}</span></DialogDescription>
        </div>
      </div>
      <p className={`notice error ${styles.error}`} role="alert">
        <CircleAlert size={18} aria-hidden="true" />{result.error}
      </p>
      <DetailFooter />
    </div>
  )

  const record = result.employee
  const openingButton = (opening: Opening, ref: RefObject<HTMLButtonElement | null>) => setOpening &&
    <Button ref={ref} className={buttons.basic} data-tone="neutral" disabled={busy} focusableWhenDisabled
      aria-label={`設定起始餘額，${opening === "annual" ? "特休" : "補休"}`} onClick={() => setOpening(opening, record)}>
      <Pencil size={18} aria-hidden="true" /><span>設定起始餘額</span>
    </Button>
  return (
    <div className={styles.detail}>
      <div className={styles.detailHead}>
        <EmployeeAvatar url={record.avatarUrl} large />
        <div className={styles.headText}>
          <DialogTitle className={draft.dialogTitle}>{record.name}</DialogTitle>
          <DialogDescription className={styles.headMeta}>
            <span className={shared.number}>{record.employeeNo}</span>
            <StatusBadge employment={record.employment} />
          </DialogDescription>
        </div>
      </div>
      {notice && <p ref={noticeRef} tabIndex={-1} className={`notice info ${styles.error}`} role="status">
        <CircleCheck size={18} aria-hidden="true" />{notice}
      </p>}
      <RecordSections record={record} balances={<>
        <AnnualLeave annual={record.annualLeave}>{openingButton("annual", annualRef)}</AnnualLeave>
        <CompLeave comp={record.compLeave}>{openingButton("comp", compRef)}</CompLeave>
      </>} />
      <History items={record.history} total={record.historyTotal} />
      <DetailFooter>
        <Button ref={editRef} className={buttons.basic} data-tone="neutral" disabled={busy} focusableWhenDisabled
          onClick={() => edit(record)}>
          <Pencil size={18} aria-hidden="true" /><span>編輯</span>
        </Button>
      </DetailFooter>
    </div>
  )
}

function DetailFooter({ children }: { children?: ReactNode }) {
  return (
    <div className={styles.detailFoot}>
      <div className={styles.footActions}>
        {children}
        <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
          <X size={18} aria-hidden="true" /><span>關閉</span>
        </DialogClose>
      </div>
    </div>
  )
}

/**
 * Two columns once the dialog is wide: the person and their post on one side, how to reach them, attendance and
 * qualifications on the other. One column keeps the same order.
 */
function RecordSections({ record, balances }: { record: EmployeeRecord; balances: ReactNode }) {
  const address = [record.addressCity, record.addressDistrict, record.addressDetail].filter(Boolean).join("")
  const note = record.note?.trim()
  return (
    <div className={styles.sections}>
      <div className={styles.column}>
        <Section title="基本資料">
          <Fact label="性別">{record.gender ? genderLabels[record.gender] ?? record.gender : undefined}</Fact>
          <Fact label="出生日期" required>{employeeDate(record.birthDate)}</Fact>
          <Fact label="身分證號" required>{record.nationalId ?? undefined}</Fact>
        </Section>
        <Section title="任職">
          <Fact label="單位">{record.unitPath ?? undefined}</Fact>
          {record.managerRoles.length > 0 && <Fact label="主管職">
            <Lines items={record.managerRoles.map((role) => {
              const term = managerTerm(role)
              return `${role.unitPath} ${managerRoleLabels[role.role]}${term && `（${term}）`}`
            })} />
          </Fact>}
          <Fact label="職務">{record.jobDuty ?? undefined}</Fact>
          <Fact label="職稱">{record.jobTitle ?? undefined}</Fact>
          <Fact label="聘用類別">{record.employmentType ?? undefined}</Fact>
          <Fact label="到職日">{employeeDate(record.hireDate)}</Fact>
          {(record.employment === "resigned" || record.resignDate) && <Fact label="離職日">{employeeDate(record.resignDate)}</Fact>}
        </Section>
        <Section title="出勤">
          <Fact label="需打卡">{record.attendanceRequired ? "是" : "否"}</Fact>
          {!record.attendanceRequired && <Fact label="免打卡原因">{record.attendanceExceptionReason ?? undefined}</Fact>}
          <Fact label="打卡帳號" empty="未對照">
            {record.punchAccounts.length ? <Lines items={punchAccountLines(record.punchAccounts)} /> : undefined}
          </Fact>
        </Section>
        {balances}
      </div>
      <div className={styles.column}>
        <Section title="聯絡">
          <Fact label="手機">{record.mobilePhone ?? undefined}</Fact>
          <Fact label="電話">{phoneText(record)}</Fact>
          <Fact label="院內分機">{record.phoneExt ?? undefined}</Fact>
          <Fact label="電子郵件">{record.email ?? undefined}</Fact>
          <Fact label="地址">{address || undefined}</Fact>
          <Fact label="LINE">{record.lineBoundAt ? "已綁定" : "未綁定"}</Fact>
        </Section>
        <Section title="學歷" list={false}>
          {record.education.length ? (
            <ul className={styles.items}>
              {record.education.map((item) => (
                <li key={item.id}>
                  <span>{item.school}{item.major && <> {item.major}</>}</span>
                  {item.highest && <span className={`${styles.status} ${styles.tag}`}>最高學歷</span>}
                </li>
              ))}
            </ul>
          ) : <p className={styles.note}><span className={styles.muted}>未登錄</span></p>}
        </Section>
        <Section title="證照" list={false}>
          {record.licenses.length ? (
            <ul className={styles.items}>
              {record.licenses.map((license) => <LicenseItem key={license.id} license={license} />)}
            </ul>
          ) : <p className={styles.note}><span className={styles.muted}>未登錄</span></p>}
        </Section>
      </div>
      {note && <Section title="備註" list={false} wide><p className={styles.note}>{note}</p></Section>}
    </div>
  )
}

/**
 * 特休 as 請假/調班 counts it: the opening balance and when it was set, what is left now, what is being approved and
 * the next anniversary grant. Grants follow the hire date, so without one nothing is granted.
 */
function AnnualLeave({ annual, children }: { annual: AnnualLeaveBalance; children?: ReactNode }) {
  const nextGrant = annual.nextGrant
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>特休</h3>
      <dl className={styles.facts}>
        <Fact label="起始餘額" required empty="未設定">
          {annual.set && annual.openingMinutes !== null ? <>
            {formatLeaveHours(annual.openingMinutes)}
            {annual.setAt && <span className={styles.muted}>（{employeeTime(annual.setAt)} 設定）</span>}
          </> : undefined}
        </Fact>
        {annual.set && annual.balanceMinutes !== null && <Fact label="目前餘額">{formatLeaveHours(annual.balanceMinutes)}</Fact>}
        {annual.set && <Fact label="簽核中">{formatLeaveHours(annual.pendingMinutes)}</Fact>}
        {annual.set && <Fact label="預排">{formatLeaveHours(annual.plannedMinutes)}</Fact>}
        <Fact label="下次發放" required empty="未設定到職日，無法發放特休">
          {annual.hireDate === null ? undefined
            : nextGrant ? `${employeeDate(nextGrant.date)} 發放 ${formatLeaveHours(nextGrant.minutes)}` : "不再發放"}
        </Fact>
      </dl>
      {children && <div className={styles.sectionAction}>{children}</div>}
    </section>
  )
}

/**
 * 補休 as 請假/調班 counts it: what it started with, what overtime earned, what is left and set aside, and the hours that
 * expire next or have expired, which can still be used.
 */
function CompLeave({ comp, children }: { comp: CompLeaveBalance; children?: ReactNode }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>補休</h3>
      <dl className={styles.facts}>
        <Fact label="起始餘額" empty="未設定">
          {comp.set ? <>
            {formatLeaveDuration(comp.openingMinutes)}
            {comp.isTest ? "（測試值）" : comp.setAt && <span className={styles.muted}>（{employeeTime(comp.setAt)} 設定）</span>}
          </> : undefined}
        </Fact>
        <Fact label="加班認列">{formatLeaveDuration(comp.earnedMinutes)}</Fact>
        <Fact label="目前餘額">{formatLeaveDuration(comp.balanceMinutes)}</Fact>
        <Fact label="簽核中">{formatLeaveDuration(comp.pendingMinutes)}</Fact>
        <Fact label="預排">{formatLeaveDuration(comp.plannedMinutes)}</Fact>
        <Fact label="最近到期" empty="沒有">
          {comp.nextExpiry ? `${employeeDate(comp.nextExpiry.date)}，${formatLeaveDuration(comp.nextExpiry.minutes)}` : undefined}
        </Fact>
        <Fact label="已到期未休">{formatLeaveDuration(comp.expiredMinutes)}</Fact>
      </dl>
      {children && <div className={styles.sectionAction}>{children}</div>}
    </section>
  )
}

/** Newest first, closed until asked for. A change without a person was made in the database directly. */
function History({ items, total }: { items: EmployeeChange[]; total: number }) {
  return (
    <Collapsible className={styles.historyBox}>
      <h3 className={styles.disclosureHeading}>
        <CollapsibleTrigger className={styles.disclosure} disabled={!total}>
          <ChevronRight className={styles.disclosureIcon} size={20} aria-hidden="true" />
          <span>異動紀錄</span>
          <span className={panel.count}>{total}<span className="sr-only">筆</span></span>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel hiddenUntilFound>
        <ol className={styles.history}>
          {items.map((change, index) => (
            <li key={index}>
              <p className={styles.historyMeta}>
                <time dateTime={change.at}>{employeeTime(change.at)}</time>
                <span>{change.actor ? <>{change.actor.name} <span className={shared.number}>{change.actor.employeeNo}</span></>
                  : "資料庫直接修改"}</span>
              </p>
              <ul className={styles.lines}>{changeLines(change).map((line, item) => <li key={item}>{line}</li>)}</ul>
            </li>
          ))}
        </ol>
        {total > items.length && <p className={styles.muted}>共 {total} 筆，僅顯示最近 {items.length} 筆。</p>}
      </CollapsiblePanel>
    </Collapsible>
  )
}

// Sections hold term and value pairs unless told otherwise.
function Section({ title, list = true, wide = false, children }: {
  title: string
  list?: boolean
  wide?: boolean
  children: ReactNode
}) {
  return (
    <section className={`${styles.section} ${wide ? styles.wide : ""}`}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {list ? <dl className={styles.facts}>{children}</dl> : children}
    </section>
  )
}

function Fact({ label, required = false, empty: emptyText = "未填", children }: {
  label: string
  required?: boolean
  empty?: string
  children?: ReactNode
}) {
  const empty = children === undefined || children === null || children === ""
  return (
    <div>
      <dt>{label}</dt>
      <dd data-missing={empty && required ? "" : undefined}>
        {empty ? required ? <><CircleAlert size={16} aria-hidden="true" />{emptyText}</>
          : <span className={styles.muted}>{emptyText}</span> : children}
      </dd>
    </div>
  )
}

// A value with several parts lists them one per line; a single part stays plain text.
function Lines({ items }: { items: string[] }) {
  if (items.length === 1) return items[0]
  return <ul className={styles.lines}>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
}

function LicenseItem({ license }: { license: EmployeeLicense }) {
  const period = licensePeriod(license)
  const meta = [license.certificateNo && `證號 ${license.certificateNo}`, period && `效期 ${period}`].filter(Boolean)
  return (
    <li>
      <span>{license.name}</span>
      <span className={styles.status} data-license={license.status}>{licenseStatusLabels[license.status]}</span>
      {meta.length > 0 && <span className={styles.itemMeta}>{meta.join("・")}</span>}
    </li>
  )
}
