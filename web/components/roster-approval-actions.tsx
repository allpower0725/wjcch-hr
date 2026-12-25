"use client"

import { useId, useRef, useState, useTransition, type FormEvent } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack } from "@ui-sdk/react/progress"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import { Ban, Check, CornerUpLeft, Send, Undo2, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { useRosterIdentity } from "./admin-identity-controls"
import {
  approvalActionLabels, rosterMonthLabel, approvalMemberStatusLabels, approvalRoleLabel, approvalStepLabel, isHospitalAction,
  type ApprovalMemberState, type ApprovalPost, type ApprovalState, type ApprovalStep, type HospitalAction, type HospitalRecipient,
} from "../lib/roster-approval"
import { monthLabel } from "../lib/attendance"
import { LoadingFeedback } from "./loading-state"
import { Notice } from "./notice"
import { ConfirmHead, Emphasis, type Fact, type MessageTone } from "./message"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

gsap.registerPlugin(useGSAP)

const actionIcons: Partial<Record<ApprovalPost["action"], typeof Send>> = {
  approve: Check,
  return: CornerUpLeft,
  reject: Ban,
  returnMember: CornerUpLeft,
  memberWithdraw: Undo2,
}

type ConfirmedPost = Exclude<ApprovalPost, { action: "unitSave" | "unitSend" | "unitOrder" }>

const actionDescription: Record<ConfirmedPost["action"], string> = {
  memberSubmit: "送出後會保留此人目前的班表，**進入主管彙整流程**。",
  memberWithdraw: "取回後可以**繼續編輯**此人的班表。",
  aggregate: "會把同仁送出的班表併成整張單位班表，**送到下一關**。",
  returnMember: "退回後，這位人員的班表**可再次編輯及送出**。",
  withdraw: "取回後會保留送出紀錄，並將本批班表**移回草稿**。",
  approve: "確認班表內容後**核准本關**。",
  return: "保留本次送出的版本，並**退回原單位處理**。",
  reject: "**結束本案件**並保留紀錄，原單位可重新編排。",
}

const actionTones: Record<ConfirmedPost["action"], MessageTone> = {
  memberSubmit: "ok", aggregate: "ok", approve: "ok", memberWithdraw: "back", withdraw: "back", returnMember: "back", return: "back", reject: "bad",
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

/** How 院級 takes part, for whoever sends a roster on to them. */
export function HospitalActionField({ value, recipient, disabled, change }: {
  value: HospitalAction | null
  recipient?: HospitalRecipient | null
  disabled?: boolean
  change(value: HospitalAction | null): void
}) {
  const id = useId()
  return (
    <Field>
      <FieldLabel className={panel.label}>院級動作<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
      <RadioGroup className={styles.radioGroup} name="hospitalAction" value={value}
        onValueChange={(next) => change(isHospitalAction(next) ? next : null)} required disabled={disabled}>
        {hospitalActions.map((option) => <label className={styles.radioOption} key={option.value}>
          <Radio value={option.value} aria-label={option.label} aria-describedby={`${id}-${option.value}`}>
            <RadioIndicator />
          </Radio>
          <span>{option.label}<span id={`${id}-${option.value}`}>
            <span className={styles.optionRecipient}>{recipient
              ? `${option.recipientLabel} ${recipient.employee} · ${recipient.title || "院級主管"}`
              : recipient === null ? "院級承接人待分派" : "暫時無法取得院級承接人"}</span>
            <span className={styles.optionDescription}>{option.description}</span>
          </span></span>
        </label>)}
      </RadioGroup>
    </Field>
  )
}

export function ApprovalAction({ request, disabled, needsHospitalAction, hospitalRecipient, subject, facts, outlined, prominent, iconClass,
  endpoint = "/api/roster/approval", noun = "班表簽核", description }: {
  request: ConfirmedPost | CaseReview
  disabled?: boolean
  needsHospitalAction?: boolean
  hospitalRecipient?: HospitalRecipient | null
  subject?: string
  /** What the action is about, row by row. */
  facts?: Fact[]
  outlined?: boolean
  /** The one thing left to do on the page: a large filled button. */
  prominent?: boolean
  /** Shows only the icon, in this style; subject goes into its name. */
  iconClass?: string
  /** Where the action is sent; noun names the work in progress and error messages; description replaces the default, its key words
   *  between **. */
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
      <DialogTrigger render={<Button />} type="button" className={iconClass ?? (outlined ? buttons.basic : prominent ? `${styles.action} ${styles.submitButton}` : styles.action)}
        data-primary={outlined || iconClass ? undefined : primary} data-tone={outlined ? (primary ? "primary" : action === "reject" ? "danger" : "neutral") : undefined}
        aria-label={subject && (action === "returnMember" || action === "return") ? `${label} ${subject}` : undefined}
        title={iconClass && label} disabled={disabled || pending}>
        {iconClass ? <Icon size={18} aria-hidden="true" /> : outlined || prominent ? <><Icon size={prominent ? 22 : 17} aria-hidden="true" /><span>{label}</span></> : label}
      </DialogTrigger>
      <DialogContent className={styles.dialog}>
        <ConfirmHead icon={Icon} titleId={titleId} message={{ tone: actionTones[action], title: `確認${label}`, facts,
          text: <p><Emphasis text={description ?? (approveOnSubmit ? "確認後，本批班表會**送出、核准並生效**。" : actionDescription[action])} /></p> }} />
        <form method="post" action={endpoint} onSubmit={submit} className={styles.stack}
          aria-labelledby={titleId} aria-busy={pending}>
          {chooseHospitalAction && <HospitalActionField value={hospitalAction} recipient={hospitalRecipient} disabled={pending}
            change={(value) => { setHospitalAction(value); setError("") }} />}
          {(reasonRequired || action === "approve" || approveOnSubmit) && <Field>
            <FieldLabel className={panel.label}>{reasonRequired ? <>處理原因<span className="required-mark" aria-hidden="true">*</span></> : "簽核意見"}</FieldLabel>
            <Textarea className={styles.input} name="reason" rows={3} maxLength={500} value={reason}
              onChange={(event) => { setReason(event.target.value); setError("") }} required={reasonRequired} disabled={pending} />
          </Field>}
          {error && <Notice tone="error" role="alert" text={error} />}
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

/** The heading 待處理事項 leads to when the roster waiting is the one shown. */
export const rosterApprovalHeading = "roster-approval"

export function RosterApprovalFooter({ approval, member, unitId, employeeId, employeeName, month, revision, hasEntries, planned, plannable,
  arrivals, disabled }: {
  approval: ApprovalState
  member: ApprovalMemberState
  unitId: number
  employeeId: number
  employeeName: string
  month: string
  revision: number
  hasEntries: boolean
  /** Days planned out of those that can be: 長假 days need no shift. */
  planned: number
  plannable: number
  /** Counts the times newly added shifts led here; each one scrolls the page down to this block. */
  arrivals: number
  disabled: boolean
}) {
  const block = useRef<HTMLElement>(null)
  const rosterFacts: Fact[] = [["員工", employeeName], ["班表", rosterMonthLabel(month)]]
  const seenArrivals = useRef(arrivals)

  useGSAP(() => {
    if (seenArrivals.current === arrivals || !block.current) return
    seenArrivals.current = arrivals
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    block.current.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true })
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: calm ? "instant" : "smooth" })
    if (!calm) gsap.fromTo(block.current, { boxShadow: "0 0 0 0 #386da780" },
      { boxShadow: "0 0 0 14px #386da700", duration: 0.6, delay: 0.45, repeat: 1, ease: "power2.out", clearProps: "boxShadow" })
  }, { dependencies: [arrivals] })

  if (member.status === "leave") {
    return (
      <section className={`${panel.panel} ${styles.footer}`} aria-label={`${employeeName}的班表送出進度`}>
        <div className={styles.heading}>
          <h2 className={styles.title}>班表送出</h2>
          <span className={panel.count} role="status">{approvalMemberStatusLabels.leave}</span>
        </div>
        <p>這個月都在已核准的長假內，不需排班或送出。</p>
      </section>
    )
  }
  const isDraft = member.status === "draft" || member.status === "returned"
  const statusLabel = member.status === "submitted" ? "已送出 · 尚未生效" : approvalMemberStatusLabels[member.status]

  if (isDraft && (member.canEdit || member.canSubmit)) {
    const left = plannable - planned
    return (
      <section ref={block} className={`${panel.panel} ${styles.submit}`} aria-label={`${employeeName}的班表送出進度`}>
        <header className={styles.submitHeader}>
          <span className={styles.submitIcon} aria-hidden="true"><Send size={24} /></span>
          <div>
            <h2 id={rosterApprovalHeading} tabIndex={-1}>送出班表</h2>
            <p>{monthLabel(month)} · {employeeName}</p>
          </div>
          <span className={styles.submitStatus} data-status={member.status} role="status">{statusLabel}</span>
        </header>
        <div className={styles.submitBody}>
          <div className={styles.stack}>
            <p className={styles.submitLead}>班表排好後要送出，才會開始簽核。</p>
            {member.reason && <p className={styles.returned}><strong>退回原因</strong>{member.reason}</p>}
            <Progress className={styles.progress} value={planned} max={Math.max(plannable, 1)}
              getValueLabel={() => `${planned}/${plannable} 日`}>
              <ProgressLabel>已排日數</ProgressLabel>
              <span className={styles.progressCount} aria-hidden="true"><strong>{planned}</strong>/{plannable} 日</span>
              <ProgressTrack className={styles.progressTrack}><ProgressIndicator className={styles.progressBar} /></ProgressTrack>
            </Progress>
            <p className={styles.meta}>{left > 0 ? `還有 ${left} 日未排` : "整個月都排好了"}</p>
          </div>
          <div className={styles.stack}>
            <h3 className={styles.subheading}>簽核流程</h3>
            <ApprovalSteps steps={member.steps} aggregation />
          </div>
        </div>
        <div className={styles.submitAction}>
          {member.canSubmit && !hasEntries && <p>請至少排定一天的班次或休息日。</p>}
          <ApprovalAction request={{ action: "memberSubmit", unitId, employeeId, month, revision }}
            disabled={disabled || !hasEntries || !member.canSubmit} subject={employeeName} facts={rosterFacts} prominent />
        </div>
      </section>
    )
  }

  return (
    <section className={`${panel.panel} ${styles.footer}`} aria-label={`${employeeName}的班表送出進度`}>
      <div className={styles.heading}>
        <h2 id={rosterApprovalHeading} className={styles.title} tabIndex={-1}>班表送出</h2>
        <span className={panel.count} role="status">{statusLabel}</span>
      </div>
      <div className={styles.stack}>
        <h3 className={styles.subheading}>簽核流程</h3>
        <ApprovalSteps steps={member.steps} aggregation />
      </div>
      {member.reason && <p className={styles.warning}>{member.reason}</p>}
      {member.canWithdraw && member.submissionId && <div className={styles.actions}>
        <ApprovalAction request={{ action: "memberWithdraw", submissionId: member.submissionId }}
          disabled={disabled} subject={employeeName} facts={rosterFacts} />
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
        // The colleague asked to agree is not a manager: no title or role beside the name.
        const actingLabel = step.action !== "confirm" && step.roles?.includes("acting") ? approvalRoleLabel("acting") : null
        const title = step.action === "confirm" ? null : actingLabel && step.title === "代理主管" ? actingLabel : step.title
        const person = [step.employee ?? "待分派", title, actingLabel !== title && actingLabel].filter(Boolean).join(" · ")
        const stepLabel = approvalStepLabel(step, aggregation)
        return <li key={step.position} className={styles.step} aria-current={current ? "step" : undefined}>
          <div className={styles.stepBody}>
            {step.units?.length ? <strong>{step.units.join("、")}</strong> : null}
            <p>{person}</p>
            <p className={styles.meta}>{stepLabel}</p>
          </div>
        </li>
      })}
    </ol>
  )
}
