"use client"

import { useId, useRef, useState, useTransition, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { ChevronLeft, ChevronRight } from "lucide-react"
import {
  approvalActionLabels, approvalMemberStatusLabels, approvalStatusLabels, approvalStepActionLabels, isHospitalAction,
  type ApprovalAggregation, type ApprovalMemberState, type ApprovalPost, type ApprovalState, type ApprovalStep, type HospitalAction,
} from "../lib/roster-approval"
import { offsetMonth } from "../lib/roster-calendar"
import { validRosterMonth } from "../lib/roster-draft"
import { LoadingFeedback, LoadingProvider, PortalLink } from "./loading-state"
import monthStyles from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

const actionDescription: Record<ApprovalPost["action"], string> = {
  memberSubmit: "送出後會保留此人目前的班表，進入主管彙整流程。",
  memberWithdraw: "取回後可以繼續編輯此人的班表。",
  aggregate: "送出後會鎖定這次彙整的班表，並送到流程中的下一層。",
  returnMember: "退回後，這位人員的班表可再次編輯及送出。",
  withdraw: "取回後會保留送出紀錄，並開立新草稿供你修改。",
  approve: "確認班表內容後核准本關。",
  return: "保留本次送出的版本，並退回原單位處理。",
  reject: "結束本案件並保留紀錄，原單位可重新編排。",
}

const hospitalActions: { value: HospitalAction; label: string; description: string }[] = [
  { value: "approve", label: "院級簽核", description: "院級核准後生效" },
  { value: "notify", label: "院級知會", description: "完成必要簽核後生效" },
]

export function ApprovalAction({ request, disabled, late, needsHospitalAction, subject }: {
  request: ApprovalPost
  disabled?: boolean
  late?: boolean
  needsHospitalAction?: boolean
  subject?: string
}) {
  const router = useRouter()
  const titleId = useId()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [hospitalAction, setHospitalAction] = useState<HospitalAction | null>(null)
  const [inFlight, setInFlight] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const [error, setError] = useState("")
  const lock = useRef(false)
  const pending = inFlight || refreshing
  const action = request.action
  const label = approvalActionLabels[action]
  const primary = action === "memberSubmit" || action === "aggregate" || action === "approve"
  const reasonRequired = action === "returnMember" || action === "return" || action === "reject"
  const chooseHospitalAction = Boolean(needsHospitalAction && (action === "approve" || action === "aggregate"))

  function resetDialog() {
    setOpen(false)
    setReason("")
    setHospitalAction(null)
    setError("")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || lock.current) return
    if (reasonRequired && !reason.trim()) {
      setError("請填寫處理原因。")
      return
    }
    if (chooseHospitalAction && !hospitalAction) {
      setError("請選擇院級知會或院級簽核。")
      return
    }

    let operation = request
    if ("reason" in operation) operation = { ...operation, reason: reason.trim() }
    if ((operation.action === "approve" || operation.action === "aggregate") && chooseHospitalAction && hospitalAction) {
      operation = { ...operation, hospitalAction }
    }
    lock.current = true
    setInFlight(true)
    setError("")
    try {
      const response = await fetch("/api/roster/approval", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(operation),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result) throw new Error(result?.error || "暫時無法處理班表簽核。")
      resetDialog()
      startRefresh(() => router.refresh())
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "暫時無法處理班表簽核。")
    } finally {
      lock.current = false
      setInFlight(false)
    }
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!pending} onOpenChange={(next) => {
      if (pending) return
      if (next) setOpen(true)
      else resetDialog()
    }}>
      <DialogTrigger render={<Button />} type="button" className={styles.action} data-primary={primary}
        aria-label={subject && (action === "returnMember" || action === "return") ? `${label} ${subject}` : undefined}
        disabled={disabled || pending}>{label}</DialogTrigger>
      <DialogContent className={styles.dialog}>
        <LoadingProvider contained>
          <LoadingFeedback message={pending ? "正在處理班表簽核…" : undefined} />
          <DialogTitle className={styles.title} id={titleId}>確認{label}</DialogTitle>
          {subject && <p className={styles.subject}>{subject}</p>}
          <DialogDescription>{actionDescription[action]}{late && " 本次送出會標示為逾期。"}</DialogDescription>
          <form method="post" action="/api/roster/approval" onSubmit={submit} className={styles.stack}
            aria-labelledby={titleId} aria-busy={pending}>
            {chooseHospitalAction && <Field>
              <FieldLabel className={panel.label}>院級動作（必填）</FieldLabel>
              <RadioGroup className={styles.radioGroup} name="hospitalAction" value={hospitalAction}
                onValueChange={(value) => {
                  setHospitalAction(isHospitalAction(value) ? value : null)
                  setError("")
                }} required disabled={pending}>
                {hospitalActions.map((option) => <label className={styles.radioOption} key={option.value}>
                  <Radio value={option.value} aria-label={option.label} aria-describedby={`${titleId}-${option.value}`}>
                    <RadioIndicator />
                  </Radio>
                  <span>{option.label}<span className={styles.optionDescription} id={`${titleId}-${option.value}`}>
                    {option.description}
                  </span></span>
                </label>)}
              </RadioGroup>
            </Field>}
            {(reasonRequired || action === "approve") && <Field>
              <FieldLabel className={panel.label}>{reasonRequired ? "處理原因（必填）" : "簽核意見（選填）"}</FieldLabel>
              <Textarea className={styles.input} name="reason" rows={3} maxLength={500} value={reason}
                onChange={(event) => { setReason(event.target.value); setError("") }} required={reasonRequired} disabled={pending} />
            </Field>}
            {error && <p role="alert" className="notice error">{error}</p>}
            <div className={styles.actions}>
              <DialogClose render={<Button />} type="button" className={styles.action} disabled={pending}>取消</DialogClose>
              <Button type="submit" className={styles.action} data-primary="true" disabled={pending}
                focusableWhenDisabled>確認{label}</Button>
            </div>
          </form>
        </LoadingProvider>
      </DialogContent>
    </Dialog>
  )
}

export function RosterApprovalFooter({ approval, member, unitId, employeeId, employeeName, month, revision, hasEntries, disabled }: {
  approval: ApprovalState
  member: ApprovalMemberState
  unitId: number
  employeeId: number
  employeeName: string
  month: string
  revision: number
  hasEntries: boolean
  disabled: boolean
}) {
  const isDraft = member.status === "draft" || member.status === "returned"
  const late = isDraft && approval.late

  return (
    <section className={`${panel.panel} ${styles.footer}`} aria-label={`${employeeName}的班表送出進度`}>
      <div className={styles.heading}>
        <h2 className={styles.title}>班表送出</h2>
        <span className={panel.count} role="status">{approvalMemberStatusLabels[member.status]}</span>
      </div>
      <p>截止日 <time dateTime={approval.dueDate}>{approval.dueDate}</time> 24:00
        {late && <span className={styles.warning}> · 已逾期，仍可送出</span>}</p>
      <div className={styles.stack}>
        <h3 className={styles.subheading}>簽核流程</h3>
        <ApprovalSteps steps={member.steps} aggregation />
      </div>
      {member.reason && <p className={styles.warning}>{member.reason}</p>}
      {isDraft && member.canSubmit && !hasEntries && <p className={styles.meta}>請至少排定一天的班次或休息日。</p>}
      {isDraft && (member.canEdit || member.canSubmit) && <div className={styles.actions}>
        <ApprovalAction request={{ action: "memberSubmit", unitId, employeeId, month, revision }}
          disabled={disabled || !hasEntries || !member.canSubmit} late={late} subject={employeeName} />
      </div>}
      {member.canWithdraw && member.submissionId && <div className={styles.actions}>
        <ApprovalAction request={{ action: "memberWithdraw", submissionId: member.submissionId }}
          disabled={disabled} subject={employeeName} />
      </div>}
    </section>
  )
}

export function ApprovalSteps({ steps, aggregation }: { steps: ApprovalStep[]; aggregation?: boolean }) {
  if (steps.length === 0) return <p className={styles.meta}>目前沒有已分派的關卡。</p>
  return (
    <ol className={styles.steps}>
      {steps.map((step) => {
        const current = step.current || step.status === "current"
        const person = [step.employee ?? "待分派", step.title,
          step.roles?.includes("acting") && step.title !== "代理主管" && "代理主管"].filter(Boolean).join(" · ")
        const actionLabel = aggregation && step.action === "approve" && step.departmentIds && !step.departmentIds.includes(1)
          ? "彙整" : approvalStepActionLabels[step.action]
        return <li key={step.position} className={styles.step} aria-current={current ? "step" : undefined}>
          <div className={styles.stepBody}>
            <strong>{step.units.join("、")}</strong>
            <p>{person}</p>
            <p className={styles.meta}>{actionLabel}{current && " · 目前關卡"}
              {!current && step.action !== "decide" && step.employee && approvalStatusLabels[step.status] &&
                ` · ${approvalStatusLabels[step.status]}`}</p>
          </div>
        </li>
      })}
    </ol>
  )
}

export function ApprovalMonthNavigation({ month }: { month: string }) {
  const router = useRouter()
  const issueId = useId()
  const [value, setValue] = useState(month)
  const [invalid, setInvalid] = useState(false)
  const [pending, startNavigation] = useTransition()
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)

  function navigate(target: string) {
    if (validRosterMonth(target) && target !== month && !pending) {
      startNavigation(() => router.push(`/roster/approvals?month=${target}`))
    }
  }

  return (
    <div className={styles.monthToolbar} aria-busy={pending}>
      <LoadingFeedback message={pending ? "正在讀取班表彙整進度…" : undefined} />
      <form action="/roster/approvals" method="get" aria-label="選擇班表月份" onSubmit={(event) => {
        event.preventDefault()
        if (validRosterMonth(value)) navigate(value)
        else setInvalid(true)
      }}>
        <Field>
          <FieldLabel className={panel.label}>班表月份</FieldLabel>
          <div className={monthStyles.monthNav}>
            <Button type="button" className={monthStyles.navButton} aria-label="上個月"
              disabled={pending || !validRosterMonth(previous)} onClick={() => navigate(previous)}>
              <ChevronLeft size={20} aria-hidden="true" />
            </Button>
            <Input type="month" name="month" min="1000-01" max="9999-12" pattern="[0-9]{4}-[0-9]{2}"
              className={monthStyles.monthInput} value={value} placeholder="YYYY-MM" readOnly={pending} required
              aria-invalid={invalid || undefined} aria-describedby={invalid ? issueId : undefined}
              onChange={(event) => {
                const input = event.currentTarget
                setValue(input.value)
                setInvalid(false)
                if (input.type === "month") navigate(input.value)
              }}
              onBlur={(event) => {
                const input = event.currentTarget
                if (!validRosterMonth(input.value)) setInvalid(true)
                else if (input.type === "text") navigate(input.value)
              }} />
            <Button type="button" className={monthStyles.navButton} aria-label="下個月"
              disabled={pending || !validRosterMonth(next)} onClick={() => navigate(next)}>
              <ChevronRight size={20} aria-hidden="true" />
            </Button>
          </div>
        </Field>
        {invalid && <p id={issueId} className={styles.warning} role="alert">請輸入有效的班表月份，例如 2026-11。</p>}
      </form>
    </div>
  )
}

export function ApprovalAggregationCard({ aggregation }: { aggregation: ApprovalAggregation }) {
  const { unitId, unit, month, members, children, status, caseId, reason, canSubmit, needsHospitalAction } = aggregation
  const readyMembers = members.filter(({ status }) => status === "submitted" || status === "effective").length
  const readyChildren = children.filter(({ status }) => status === "submitted" || status === "effective").length
  const headingId = useId()

  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby={headingId}>
      <div className={styles.heading}>
        <h3 className={styles.title} id={headingId}>{unit}</h3>
        {status && status !== "draft" && <span className={panel.count} role="status">{approvalMemberStatusLabels[status]}</span>}
      </div>
      <div className={styles.progress}>
        {members.length > 0 && <p><strong>{readyMembers}/{members.length}</strong> 人已送出</p>}
        {children.length > 0 && <p><strong>{readyChildren}/{children.length}</strong> 下層單位已送出</p>}
      </div>
      {reason && !caseId && <p className={styles.warning}>{reason}</p>}
      {members.length > 0 && <div className={styles.stack}>
          <h4 className={styles.subheading}>個人班表</h4>
        <ul className={styles.items}>
          {members.map((member) => <li className={styles.receipt} key={member.employeeId}>
            <div className={styles.receiptMain}>
              <PortalLink href={`/roster?unit=${member.departmentId ?? unitId}&month=${month}&view=edit&person=${member.employeeId}`}
                className={styles.receiptLink}>{member.name}</PortalLink>
              {member.reason && <p className={styles.warning}>{member.reason}</p>}
            </div>
            <span className={styles.receiptStatus} data-status={member.status}>{approvalMemberStatusLabels[member.status]}</span>
            {member.canReturn && member.submissionId && <ApprovalAction
              request={{ action: "returnMember", submissionId: member.submissionId, reason: "" }} subject={member.name} />}
          </li>)}
        </ul>
      </div>}
      {children.length > 0 && <div className={styles.stack}>
        <h4 className={styles.subheading}>下層單位</h4>
        <ul className={styles.items}>
          {children.map((child) => <li className={styles.receipt} key={child.unitId}>
            <div className={styles.receiptMain}>
              {child.caseId ? <PortalLink href={`/roster/approvals?month=${month}&case=${child.caseId}`}
                className={styles.receiptLink}>{child.unit}</PortalLink> : <strong>{child.unit}</strong>}
            </div>
            <span className={styles.receiptStatus} data-status={child.status}>{approvalMemberStatusLabels[child.status]}</span>
            {child.canReturn && child.caseId && child.position != null && <ApprovalAction
              request={{ action: "return", caseId: child.caseId, position: child.position, reason: "" }} subject={child.unit} />}
          </li>)}
        </ul>
      </div>}
      {(canSubmit || caseId) && <div className={styles.actions}>
        {canSubmit && <ApprovalAction request={{ action: "aggregate", unitId, month }} needsHospitalAction={needsHospitalAction}
          subject={unit} />}
        {caseId && <Button className={styles.action} render={<PortalLink href={`/roster/approvals?month=${month}&case=${caseId}`} />}>
          查看彙整班表
        </Button>}
      </div>}
    </section>
  )
}
