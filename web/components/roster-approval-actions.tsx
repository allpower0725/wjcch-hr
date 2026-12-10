"use client"

import { useId, useRef, useState, useTransition, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { Ban, Check, ChevronLeft, ChevronRight, CornerUpLeft, Send, Undo2, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { useRosterIdentity } from "./admin-identity-controls"
import {
  approvalActionLabels, approvalMemberStatusLabels, approvalRoleLabel, approvalStatusLabels, approvalStepActionLabels, isHospitalAction,
  type ApprovalMemberState, type ApprovalPost, type ApprovalState, type ApprovalStep, type HospitalAction, type HospitalRecipient,
} from "../lib/roster-approval"
import { offsetMonth } from "../lib/roster-calendar"
import { validRosterMonth } from "../lib/roster-draft"
import { LoadingFeedback } from "./loading-state"
import buttons from "./action-button.module.css"
import monthStyles from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

const actionIcons: Partial<Record<ApprovalPost["action"], typeof Send>> = {
  approve: Check,
  return: CornerUpLeft,
  reject: Ban,
  returnMember: CornerUpLeft,
  memberWithdraw: Undo2,
}

const actionDescription: Record<ApprovalPost["action"], string> = {
  memberSubmit: "送出後會保留此人目前的班表，進入主管彙整流程。",
  memberWithdraw: "取回後可以繼續編輯此人的班表。",
  aggregate: "本批會納入可送出的個人班表，並送到下一關。",
  returnMember: "退回後，這位人員的班表可再次編輯及送出。",
  withdraw: "取回後會保留送出紀錄，並將本批班表移回草稿。",
  approve: "確認班表內容後核准本關。",
  return: "保留本次送出的版本，並退回原單位處理。",
  reject: "結束本案件並保留紀錄，原單位可重新編排。",
}

/** A review of a shared approval case such as a punch correction, sent to /api/approvals. */
export type CaseReview = {
  action: "approvalReview"
  caseId: string
  decision: "approve" | "return" | "reject"
  position: number
  reason: string
  hospitalAction?: HospitalAction
}

const hospitalActions: { value: HospitalAction; label: string; recipientLabel: string; description: string }[] = [
  { value: "approve", label: "院級簽核", recipientLabel: "簽核人", description: "院級核准後生效" },
  { value: "notify", label: "院級知會", recipientLabel: "知會對象", description: "完成必要簽核後生效" },
]

export function ApprovalAction({ request, disabled, late, needsHospitalAction, hospitalRecipient, subject, outlined,
  endpoint = "/api/roster/approval", noun = "班表簽核", description }: {
  request: ApprovalPost | CaseReview
  disabled?: boolean
  late?: boolean
  needsHospitalAction?: boolean
  hospitalRecipient?: HospitalRecipient | null
  subject?: string
  outlined?: boolean
  /** Where the action is sent; noun names the work in progress and error messages; description replaces the default. */
  endpoint?: string
  noun?: string
  description?: string
}) {
  const router = useRouter()
  const rosterIdentity = useRosterIdentity()
  const titleId = useId()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [hospitalAction, setHospitalAction] = useState<HospitalAction | null>(null)
  const [inFlight, setInFlight] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const [error, setError] = useState("")
  const lock = useRef(false)
  const pending = inFlight || refreshing
  const action = request.action === "approvalReview" ? request.decision : request.action
  const approveOnSubmit = request.action === "aggregate" && request.approveOnSubmit === true
  const label = approveOnSubmit ? "送出並核准" : approvalActionLabels[action]
  const primary = action === "memberSubmit" || action === "aggregate" || action === "approve"
  const Icon = actionIcons[action] ?? Send
  const outlineConfirmation = action === "memberSubmit" || action === "memberWithdraw" || action === "aggregate"
  const confirmationClass = outlineConfirmation ? buttons.basic : styles.action
  const reasonRequired = action === "returnMember" || action === "return" || action === "reject"
  const chooseHospitalAction = Boolean(needsHospitalAction && !approveOnSubmit && (action === "approve" || action === "aggregate"))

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
    if ("reason" in operation || (operation.action === "aggregate" && operation.approveOnSubmit)) {
      operation = { ...operation, reason: reason.trim() }
    }
    if ((action === "approve" || action === "aggregate") && chooseHospitalAction && hospitalAction &&
        (operation.action === "approve" || operation.action === "aggregate" || operation.action === "approvalReview")) {
      operation = { ...operation, hospitalAction }
    }
    lock.current = true
    setInFlight(true)
    setError("")
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", [rosterIdentityHeader]: rosterIdentity },
        body: JSON.stringify(operation),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result) throw new Error(result?.error || `暫時無法處理${noun}。`)
      resetDialog()
      startRefresh(() => router.refresh())
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : `暫時無法處理${noun}。`)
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
      <LoadingFeedback message={pending ? `正在處理${noun}…` : undefined} />
      <DialogTrigger render={<Button />} type="button" className={outlined ? buttons.basic : styles.action}
        data-primary={outlined ? undefined : primary} data-tone={outlined ? (primary ? "primary" : action === "reject" ? "danger" : "neutral") : undefined}
        aria-label={subject && (action === "returnMember" || action === "return") ? `${label} ${subject}` : undefined}
        disabled={disabled || pending}>
        {outlined ? <><Icon size={17} aria-hidden="true" /><span>{label}</span></> : label}
      </DialogTrigger>
      <DialogContent className={styles.dialog}>
        <DialogTitle className={styles.title} id={titleId}>確認{label}</DialogTitle>
        {subject && <p className={styles.subject}>{subject}</p>}
        <DialogDescription>{description ?? (approveOnSubmit ? "確認後，本批班表會送出、核准並生效。" : actionDescription[action])}
          {late && " 本次送出會標示為逾期。"}</DialogDescription>
        <form method="post" action={endpoint} onSubmit={submit} className={styles.stack}
          aria-labelledby={titleId} aria-busy={pending}>
          {chooseHospitalAction && <Field>
            <FieldLabel className={panel.label}>院級動作<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
            <RadioGroup className={styles.radioGroup} name="hospitalAction" value={hospitalAction}
              onValueChange={(value) => {
                setHospitalAction(isHospitalAction(value) ? value : null)
                setError("")
              }} required disabled={pending}>
              {hospitalActions.map((option) => <label className={styles.radioOption} key={option.value}>
                <Radio value={option.value} aria-label={option.label} aria-describedby={`${titleId}-${option.value}`}>
                  <RadioIndicator />
                </Radio>
                <span>{option.label}<span id={`${titleId}-${option.value}`}>
                  <span className={styles.optionRecipient}>{hospitalRecipient
                    ? `${option.recipientLabel} ${hospitalRecipient.employee} · ${hospitalRecipient.title || "院級主管"}`
                    : hospitalRecipient === null ? "院級承接人待分派" : "暫時無法取得院級承接人"}</span>
                  <span className={styles.optionDescription}>{option.description}</span>
                </span></span>
              </label>)}
            </RadioGroup>
          </Field>}
          {(reasonRequired || action === "approve" || approveOnSubmit) && <Field>
            <FieldLabel className={panel.label}>{reasonRequired ? <>處理原因<span className="required-mark" aria-hidden="true">*</span></> : "簽核意見"}</FieldLabel>
            <Textarea className={styles.input} name="reason" rows={3} maxLength={500} value={reason}
              onChange={(event) => { setReason(event.target.value); setError("") }} required={reasonRequired} disabled={pending} />
          </Field>}
          {error && <p role="alert" className="notice error">{error}</p>}
          <div className={styles.actions}>
            <DialogClose render={<Button />} type="button" className={confirmationClass}
              data-tone={outlineConfirmation ? "neutral" : undefined} disabled={pending}>
              {outlineConfirmation ? <><X size={17} aria-hidden="true" /><span>取消</span></> : "取消"}
            </DialogClose>
            <Button type="submit" className={confirmationClass} data-primary={outlineConfirmation ? undefined : "true"}
              data-tone={outlineConfirmation ? "primary" : undefined} disabled={pending} focusableWhenDisabled>
              {outlineConfirmation ? <><Icon size={17} aria-hidden="true" /><span>確認{label}</span></> : `確認${label}`}
            </Button>
          </div>
        </form>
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
  const statusLabel = member.status === "submitted" ? "已送出 · 尚未生效" : approvalMemberStatusLabels[member.status]

  return (
    <section className={`${panel.panel} ${styles.footer}`} aria-label={`${employeeName}的班表送出進度`}>
      <div className={styles.heading}>
        <h2 className={styles.title}>班表送出</h2>
        <span className={panel.count} role="status">{statusLabel}</span>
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
          disabled={disabled || !hasEntries || !member.canSubmit} late={late} subject={employeeName} outlined />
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
        const actingLabel = step.roles?.includes("acting") ? approvalRoleLabel("acting") : null
        const title = actingLabel && step.title === "代理主管" ? actingLabel : step.title
        const person = [step.employee ?? "待分派", title, actingLabel !== title && actingLabel].filter(Boolean).join(" · ")
        const actionLabel = aggregation && step.action === "approve" && step.departmentIds && !step.departmentIds.includes(1)
          ? "彙整" : approvalStepActionLabels[step.action]
        const statusLabel = current ? "目前關卡"
          : step.action !== "decide" && step.employee ? approvalStatusLabels[step.status] : undefined
        const stepLabel = !current && step.action === "approve" && step.status === "waiting" && step.employee
          ? `待${actionLabel}` : [actionLabel, statusLabel].filter(Boolean).join(" · ")
        return <li key={step.position} className={styles.step} aria-current={current ? "step" : undefined}>
          <div className={styles.stepBody}>
            <strong>{step.units.join("、")}</strong>
            <p>{person}</p>
            <p className={styles.meta}>{stepLabel}</p>
          </div>
        </li>
      })}
    </ol>
  )
}

export function ApprovalMonthNavigation({ month, unitId }: { month: string; unitId?: number }) {
  const router = useRouter()
  const issueId = useId()
  const [value, setValue] = useState(month)
  const [invalid, setInvalid] = useState(false)
  const [pending, startNavigation] = useTransition()
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)

  function navigate(target: string) {
    if (validRosterMonth(target) && target !== month && !pending) {
      const search = new URLSearchParams({ month: target })
      if (unitId !== undefined) search.set("unit", String(unitId))
      startNavigation(() => router.push(`/approvals?${search}`))
    }
  }

  return (
    <div className={styles.monthToolbar} aria-busy={pending}>
      <LoadingFeedback message={pending ? "正在讀取單位簽核進度…" : undefined} />
      <form action="/approvals" method="get" aria-label="選擇班表月份" onSubmit={(event) => {
        event.preventDefault()
        if (validRosterMonth(value)) navigate(value)
        else setInvalid(true)
      }}>
        {unitId !== undefined && <input type="hidden" name="unit" value={unitId} />}
        <Field className={styles.monthField}>
          <FieldLabel className={panel.label}>班表月份</FieldLabel>
          <div className={`${monthStyles.monthNav} ${styles.monthControls}`}>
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
