"use client"

import { useRef, useState, type CSSProperties, type ReactNode } from "react"
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Check, ChevronDown, CircleAlert, Eye, UserRound, X } from "lucide-react"
import { avatarSource, employeeDate, employeeTime, employmentLabels, filterEmployees, genderLabels, missingIdentity, phoneText,
  statusCounts, statusFilters, unitLabels, type EmployeeDetailResult, type EmployeeOverview, type EmployeeRecord,
  type EmployeeSummary, type EmployeeUnit, type StatusFilter } from "../lib/employee-maintenance"
import { LoadingFeedback } from "./loading-state"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type Detail = { person: EmployeeSummary; result: EmployeeDetailResult }

const unavailable = { status: 503, error: "暫時無法讀取這位員工的資料，請稍後再試。" }
const allUnits = "all"

async function readDetail(employeeId: number): Promise<EmployeeDetailResult> {
  try {
    const response = await fetch("/api/employees", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "detail", employeeId }),
    })
    const result: EmployeeDetailResult | { error?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") return { status: response.status, error: result.error }
    return response.ok && "employee" in result ? result : unavailable
  } catch {
    return unavailable
  }
}

export function EmployeeMaintenance({ initial }: { initial: EmployeeOverview }) {
  const { employees, units } = initial
  const [query, setQuery] = useState("")
  const [unitId, setUnitId] = useState<number | null>(null)
  const [status, setStatus] = useState<StatusFilter>("active")
  const [pending, setPending] = useState<string>()
  const [open, setOpen] = useState(false)
  // Keeps the dialog's content while it animates closed.
  const [detail, setDetail] = useState<Detail>()
  const invoker = useRef<HTMLElement | null>(null)
  const request = useRef(0)

  const visible = filterEmployees(employees, units, { query, unitId, status })
  const counts = statusCounts(employees, units, { query, unitId })

  async function show(person: EmployeeSummary) {
    // The dialog has no trigger part, so remember the button that opened it for focus on close.
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const current = ++request.current
    setPending("正在讀取員工資料…")
    const result = await readDetail(person.employeeId)
    if (current !== request.current) return
    setPending(undefined)
    setDetail({ person, result })
    setOpen(true)
  }

  return (
    <div className={shared.layout}>
      <LoadingFeedback message={pending} />
      <search className={`${panel.panel} ${styles.controls}`} aria-label="篩選員工">
        <Field className={shared.field}>
          <FieldLabel className={panel.label}>搜尋員工</FieldLabel>
          <FieldDescription className={shared.fieldHint}>輸入姓名或員工編號。</FieldDescription>
          <Input className={`${draft.note} ${shared.search}`} type="search" name="q" value={query}
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
            onValueChange={setQuery} />
        </Field>
        <UnitSelect units={units} value={unitId} change={setUnitId} />
        <StatusSelect value={status} counts={counts} change={setStatus} />
      </search>

      <p className={shared.resultCount} role="status">共 {visible.length} 人</p>
      {visible.length ? (
        <ul className={styles.rows}>
          {visible.map((person) => (
            <EmployeeRow key={person.employeeId} person={person} busy={pending !== undefined} view={() => void show(person)} />
          ))}
        </ul>
      ) : <p className={shared.empty}>沒有符合條件的員工。</p>}

      <Dialog open={open} presentation="auto" onOpenChange={(next) => { if (!next) setOpen(false) }}>
        <DialogContent className={`${draft.dialog} ${styles.dialog}`} finalFocus={() =>
          invoker.current?.isConnected ? invoker.current : null}>
          {detail && <DetailView key={detail.person.employeeId} detail={detail} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function UnitSelect({ units, value, change }: { units: EmployeeUnit[]; value: number | null; change(unit: number | null): void }) {
  const labels = unitLabels(units)
  const items = [{ value: allUnits, label: "全部單位", depth: 0 },
    ...units.map((unit) => ({ value: String(unit.id), label: labels.get(unit.id) ?? unit.name, name: unit.name, depth: unit.depth }))]
  const selected = items.find((item) => item.value === (value === null ? allUnits : String(value)))
  return (
    <Select items={items} value={selected?.value ?? allUnits} presentation="auto" onValueChange={(next) => {
      if (next !== null) change(next === allUnits ? null : Number(next))
    }}>
      <div className={shared.selectField}>
        <SelectLabel className={panel.label}>單位</SelectLabel>
        <SelectTrigger className={panel.trigger} title={selected?.label}>
          <SelectValue className={panel.triggerValue}>{() => selected?.label}</SelectValue>
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
      </div>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => (
          <SelectItem className={`${panel.option} ${styles.unitOption}`} key={item.value} value={item.value} label={item.label}
            style={{ "--depth": item.depth } as CSSProperties}>
            <span className={panel.value}>{"name" in item ? item.name : item.label}</span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
      <div className={shared.selectField}>
        <SelectLabel className={panel.label}>人事狀態</SelectLabel>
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

function DetailView({ detail }: { detail: Detail }) {
  const { person, result } = detail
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
      <div className={styles.sections}>
        <RecordSections record={record} />
      </div>
      <DetailFooter updatedAt={record.updatedAt} />
    </div>
  )
}

function DetailFooter({ updatedAt }: { updatedAt?: string }) {
  return (
    <div className={styles.detailFoot}>
      {updatedAt && <p className={shared.meta}>最後更新 <time dateTime={updatedAt}>{employeeTime(updatedAt)}</time></p>}
      <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
        <X size={18} aria-hidden="true" /><span>關閉</span>
      </DialogClose>
    </div>
  )
}

function RecordSections({ record }: { record: EmployeeRecord }) {
  const address = [record.addressCity, record.addressDistrict, record.addressDetail].filter(Boolean).join("")
  return <>
    <Section title="基本資料">
      <Fact label="員工編號">{record.employeeNo}</Fact>
      <Fact label="姓名">{record.name}</Fact>
      <Fact label="性別">{record.gender ? genderLabels[record.gender] ?? record.gender : undefined}</Fact>
      <Fact label="出生日期" required>{employeeDate(record.birthDate)}</Fact>
      <Fact label="身分證號" required>{record.nationalId ?? undefined}</Fact>
    </Section>
    <Section title="任職">
      <Fact label="單位">{record.unitPath ?? undefined}</Fact>
      <Fact label="職務">{record.jobDuty ?? undefined}</Fact>
      <Fact label="職稱">{record.jobTitle ?? undefined}</Fact>
      <Fact label="聘用類別">{record.employmentType ?? undefined}</Fact>
      <Fact label="人事狀態">{employmentLabels[record.employment]}</Fact>
      <Fact label="到職日">{employeeDate(record.hireDate)}</Fact>
      {(record.employment === "resigned" || record.resignDate) && <Fact label="離職日">{employeeDate(record.resignDate)}</Fact>}
    </Section>
    <Section title="聯絡">
      <Fact label="手機">{record.mobilePhone ?? undefined}</Fact>
      <Fact label="電話">{phoneText(record)}</Fact>
      <Fact label="電子郵件">{record.email ?? undefined}</Fact>
      <Fact label="地址">{address || undefined}</Fact>
      <Fact label="LINE">{record.lineBoundAt ? <>已綁定（<time dateTime={record.lineBoundAt}>{employeeTime(record.lineBoundAt)}</time>）</> : "未綁定"}</Fact>
    </Section>
    <Section title="出勤">
      <Fact label="需打卡">{record.attendanceRequired ? "是" : "否"}</Fact>
      {!record.attendanceRequired && <Fact label="免打卡原因">{record.attendanceExceptionReason ?? undefined}</Fact>}
    </Section>
    <Section title="備註" list={false}>
      <p className={styles.note}>{record.note?.trim() || <span className={styles.muted}>無</span>}</p>
    </Section>
  </>
}

// Sections hold term and value pairs unless told otherwise.
function Section({ title, list = true, children }: { title: string; list?: boolean; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {list ? <dl className={styles.facts}>{children}</dl> : children}
    </section>
  )
}

function Fact({ label, required = false, children }: { label: string; required?: boolean; children?: ReactNode }) {
  const empty = children === undefined || children === null || children === ""
  return (
    <div>
      <dt>{label}</dt>
      <dd data-missing={empty && required ? "" : undefined}>
        {empty ? required ? <><CircleAlert size={16} aria-hidden="true" />未填</> : <span className={styles.muted}>未填</span> : children}
      </dd>
    </div>
  )
}
