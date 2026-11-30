"use client"

import { useEffect, useRef, useState, useTransition, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { ChevronDown, ClipboardCheck } from "lucide-react"
import {
  approvalActionLabels, approvalRoleLabel, approvalStatusLabels, approvalStepActionLabels, isHospitalAction,
  type ApprovalMutation, type ApprovalPolicy, type ApprovalPost, type ApprovalPreview, type ApprovalPreviewActor,
  type ApprovalPreviewActors, type ApprovalState, type ApprovalStep, type ApprovalUnit, type HospitalAction,
  type HospitalManager,
} from "../lib/roster-approval"
import { LoadingFeedback, LoadingProvider, PortalLink } from "./loading-state"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

type DialogMutation = Exclude<ApprovalMutation, { action: "policy" }>
const actionDescription: Record<DialogMutation["action"], string> = {
  submit: "送出後會鎖定目前版本，並依實際主管指派進入簽核。",
  withdraw: "取回後會保留送出紀錄，並開立新草稿供你修改。",
  approve: "確認班表內容後核准本關，案件會接續下一關。",
  return: "保留本次送出的版本，另開草稿供原單位修正。",
  reject: "結束本案件並保留紀錄，原單位可重新編排。",
}

async function requestApproval<T>(request: ApprovalPost, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/roster/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal,
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || "暫時無法處理班表簽核。")
  return result
}

function useApprovalMutation() {
  const router = useRouter()
  const [inFlight, setInFlight] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const [error, setError] = useState("")
  const lock = useRef(false)

  async function run(request: ApprovalMutation) {
    if (lock.current) return false
    lock.current = true
    setError("")
    setInFlight(true)
    try {
      await requestApproval(request)
      startRefresh(() => router.refresh())
      return true
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "暫時無法處理班表簽核。")
      return false
    } finally {
      lock.current = false
      setInFlight(false)
    }
  }

  return { run, pending: inFlight || refreshing, error, clearError: () => setError("") }
}

export function ApprovalAction({ request, disabled, late, needsHospitalAction }: {
  request: DialogMutation
  disabled?: boolean
  late?: boolean
  needsHospitalAction?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [hospitalAction, setHospitalAction] = useState<HospitalAction | null>(null)
  const { run, pending, error, clearError } = useApprovalMutation()
  const label = approvalActionLabels[request.action]
  const review = request.action === "approve" || request.action === "return" || request.action === "reject"
  const reasonRequired = request.action === "return" || request.action === "reject"
  const chooseHospitalAction = request.action === "approve" && needsHospitalAction

  function resetDialog() {
    setOpen(false)
    setReason("")
    setHospitalAction(null)
    clearError()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || (reasonRequired && !reason.trim()) || (chooseHospitalAction && !hospitalAction)) return
    const operation = review ? { ...request, reason: reason.trim() } : request
    if (operation.action === "approve" && chooseHospitalAction && hospitalAction) {
      operation.hospitalAction = hospitalAction
    }
    if (await run(operation)) resetDialog()
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!pending} onOpenChange={(next) => {
      if (pending) return
      if (next) setOpen(true)
      else resetDialog()
    }}>
      <DialogTrigger render={<Button />} className={styles.action} data-primary={request.action === "submit" || request.action === "approve"}
        disabled={disabled || pending}>{label}</DialogTrigger>
      <DialogContent className={styles.dialog}>
        <LoadingProvider contained>
          <LoadingFeedback message={pending ? "正在處理班表簽核…" : undefined} />
          <DialogTitle className={styles.title}>確認{label}</DialogTitle>
          <DialogDescription>{actionDescription[request.action]}{late && request.action === "submit" && " 本次送出會標示為逾期。"}</DialogDescription>
          <form onSubmit={submit} className={styles.stack} aria-busy={pending}>
            {chooseHospitalAction && <Field>
              <FieldLabel className={panel.label}>院級動作（必填）</FieldLabel>
              <RadioGroup className={styles.radioGroup} name="hospitalAction" value={hospitalAction}
                onValueChange={(value) => setHospitalAction(isHospitalAction(value) ? value : null)} required disabled={pending}>
                {hospitalActions.map((option) => <label className={styles.radioOption} key={option.value}>
                  <Radio value={option.value}><RadioIndicator /></Radio>
                  {option.label}
                </label>)}
              </RadioGroup>
            </Field>}
            {review && <Field>
              <FieldLabel className={panel.label}>{reasonRequired ? "處理原因" : "簽核意見（選填）"}</FieldLabel>
              <Textarea className={styles.input} rows={3} maxLength={500} value={reason}
                onChange={(event) => setReason(event.target.value)} required={reasonRequired} disabled={pending} />
            </Field>}
            {error && <p role="alert" className="notice error">{error}</p>}
            <div className={styles.actions}>
              <DialogClose render={<Button />} className={styles.action} disabled={pending}>取消</DialogClose>
              <Button type="submit" className={styles.action} data-primary="true"
                disabled={pending || (reasonRequired && !reason.trim()) || (chooseHospitalAction && !hospitalAction)}
                focusableWhenDisabled>確認{label}</Button>
            </div>
          </form>
        </LoadingProvider>
      </DialogContent>
    </Dialog>
  )
}

export function RosterApprovalFooter({ approval, unitId, month, revision, hasEntries, disabled }: {
  approval: ApprovalState
  unitId: number
  month: string
  revision: number
  hasEntries: boolean
  disabled: boolean
}) {
  return (
    <section className={`${panel.panel} ${styles.footer}`} aria-label="班表送出進度">
      <div className={styles.heading}>
        <h2 className={styles.title}>班表送出</h2>
        <span className={panel.count}>{approvalStatusLabels[approval.status]}</span>
      </div>
      <p>截止日 {approval.dueDate} 24:00{approval.late && <span className={styles.warning}> · 已逾期</span>}</p>
      {approval.responsible && approval.status === "draft" && <p>送出主管 {approval.responsible}</p>}
      {approval.blockReason && <p className={styles.warning}>{approval.blockReason}</p>}
      {approval.lastReturn && approval.status === "draft" && <p>上次處理意見 {approval.lastReturn}</p>}
      {approval.missingUnits.length > 0 && <p className={styles.warning}>下層尚未送出 {approval.missingUnits.join("、")}</p>}
      <div className={styles.actions}>
        {approval.isSubmitter && approval.status === "draft" && <ApprovalAction request={{ action: "submit", unitId, month, revision }}
          disabled={disabled || !hasEntries || !approval.canSubmit} late={approval.late} />}
        {approval.canWithdraw && approval.caseId && <ApprovalAction request={{ action: "withdraw", caseId: approval.caseId }} disabled={disabled} />}
        {approval.canReview && <Button className={styles.action} render={<PortalLink href="/roster/approvals" />}>
          <ClipboardCheck size={17} aria-hidden="true" />主管簽核
        </Button>}
      </div>
    </section>
  )
}

const hospitalActions: { value: HospitalAction; label: string }[] = [
  { value: "approve", label: "院級簽核" }, { value: "notify", label: "院級知會" },
]

type SelectOption = { value: string; label: string }

function ApprovalSelect({ label, placeholder, value, items, disabled, onValueChange }: {
  label: string
  placeholder: string
  value: string | null
  items: SelectOption[]
  disabled: boolean
  onValueChange(value: string | null): void
}) {
  return (
    <Select items={items} value={value} placeholder={placeholder} presentation="auto"
      disabled={disabled} onValueChange={onValueChange}>
      <SelectLabel className={panel.label}>{label}</SelectLabel>
      <SelectTrigger className={styles.select}><SelectValue /><ChevronDown size={17} aria-hidden="true" /></SelectTrigger>
      <SelectContent className={panel.options}>{items.map((option) =>
        <SelectItem key={option.value} value={option.value} className={panel.option}>{option.label}</SelectItem>,
      )}</SelectContent>
    </Select>
  )
}

export function ApprovalPolicyEditor({ policies, hospitalManagers }: {
  policies: ApprovalPolicy[]
  hospitalManagers: HospitalManager[]
}) {
  const [unitId, setUnitId] = useState<number>()
  const [managerId, setManagerId] = useState<number | null>(null)
  const [saved, setSaved] = useState(false)
  const { run, pending, error, clearError } = useApprovalMutation()
  const units = policies.map((policy) => ({ value: String(policy.unitId), label: policy.unit }))
  const managers = hospitalManagers.map((manager) => ({
    value: String(manager.id),
    label: [manager.name, manager.title].filter(Boolean).join(" · "),
  }))
  const selectedPolicy = policies.find((policy) => policy.unitId === unitId)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!unitId || !managerId || pending) return
    setSaved(await run({ action: "policy", unitId, hospitalManagerId: managerId }))
  }

  if (!units.length) return null
  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-policy-title">
      <h2 className={styles.title} id="approval-policy-title">院級承接設定</h2>
      <LoadingFeedback message={pending ? "正在儲存簽核設定…" : undefined} />
      <form onSubmit={submit} className={styles.stack} aria-busy={pending}>
        <div className={styles.policyChoices}>
          <ApprovalSelect label="排班單位" items={units} value={unitId ? String(unitId) : null}
            placeholder="選擇排班單位" disabled={pending} onValueChange={(value) => {
              const selected = policies.find((policy) => String(policy.unitId) === value)
              setUnitId(selected?.unitId)
              setManagerId(selected?.hospitalManagerId ?? null)
              setSaved(false)
              clearError()
            }} />
          <ApprovalSelect label="院級承接人" items={managers} value={managerId ? String(managerId) : null}
            placeholder="選擇有效指派" disabled={!unitId || pending || !managers.length} onValueChange={(value) => {
              setManagerId(hospitalManagers.find((manager) => String(manager.id) === value)?.id ?? null)
              setSaved(false)
              clearError()
            }} />
        </div>
        {selectedPolicy?.needsReview && !saved && <p className={styles.warning}>先前的院級承接設定待確認。</p>}
        {!managers.length && <p className={styles.warning}>目前沒有有效的院級主管指派。</p>}
        {error && <p role="alert" className="notice error">{error}</p>}
        <p role="status">{saved ? "已儲存設定，適用於接下來送出的班表。" : ""}</p>
        <div className={styles.actions}><Button type="submit" className={styles.action} data-primary="true"
          disabled={!unitId || !managerId || pending}>儲存設定</Button></div>
      </form>
    </section>
  )
}

export function ApprovalSteps({ steps }: { steps: ApprovalStep[] }) {
  if (steps.length === 0) return <p>目前沒有已分派的關卡。</p>
  return (
    <ol className={styles.items}>
      {steps.map((step) => <li key={step.position} className={styles.item}>
        <strong>{step.position}. {step.units.join("、")}</strong>
        <p>{[step.employee ?? "待分派", step.title,
          step.roles?.includes("acting") && step.title !== "代理主管" && "代理主管"].filter(Boolean).join(" · ")}</p>
        <p>{approvalStepActionLabels[step.action]}{step.action !== "decide" && step.employee &&
          approvalStatusLabels[step.status] && ` · ${approvalStatusLabels[step.status]}`}</p>
      </li>)}
    </ol>
  )
}

export function ApprovalPreviewEditor({ units }: { units: ApprovalUnit[] }) {
  const [unitId, setUnitId] = useState<number>()
  if (!units.length) return null
  return (
    <section className={`${panel.panel} ${styles.stack}`} aria-labelledby="approval-preview-title">
      <h2 className={styles.title} id="approval-preview-title">簽核路徑預覽</h2>
      <ApprovalSelect label="發起單位" items={units.map((unit) => ({ value: String(unit.unitId), label: unit.unit }))}
        value={unitId ? String(unitId) : null} placeholder="選擇單位" disabled={false}
        onValueChange={(value) => setUnitId(units.find((unit) => String(unit.unitId) === value)?.unitId)} />
      {unitId && <ApprovalPreviewForm key={unitId} unitId={unitId} />}
    </section>
  )
}

function actorValue(actor: ApprovalPreviewActor) {
  return `${actor.id}/${actor.departmentId ?? ""}`
}

function ApprovalPreviewForm({ unitId }: { unitId: number }) {
  const [actors, setActors] = useState<ApprovalPreviewActor[] | null>(null)
  const [actorValueSelected, setActorValue] = useState<string | null>(null)
  const [preview, setPreview] = useState<ApprovalPreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [loadError, setLoadError] = useState("")
  const [previewError, setPreviewError] = useState("")
  const [actorLoadAttempt, setActorLoadAttempt] = useState(0)
  const previewRequest = useRef<AbortController | null>(null)
  const loadingActors = actors === null && !loadError
  const pending = loadingActors || previewing
  const options = (actors ?? []).map((actor) => ({
    value: actorValue(actor),
    label: [actor.name, actor.title, actor.department, approvalRoleLabel(actor.role)].filter(Boolean).join(" · "),
  }))
  const selectedActor = actors?.find((actor) => actorValue(actor) === actorValueSelected)

  useEffect(() => {
    const controller = new AbortController()
    requestApproval<ApprovalPreviewActors>({ action: "previewActors", unitId }, controller.signal)
      .then(({ actors: eligible }) => {
        if (!controller.signal.aborted) setActors(eligible)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "暫時無法讀取發起人。")
      })
    return () => {
      controller.abort()
      previewRequest.current?.abort()
    }
  }, [unitId, actorLoadAttempt])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedActor || previewRequest.current) return
    const controller = new AbortController()
    previewRequest.current = controller
    setPreview(null)
    setPreviewError("")
    setPreviewing(true)
    try {
      const result = await requestApproval<ApprovalPreview>({
        action: "preview", unitId, initiatorId: selectedActor.id,
        initiatorDepartmentId: selectedActor.departmentId ?? undefined,
      }, controller.signal)
      if (!controller.signal.aborted) setPreview(result)
    } catch (error) {
      if (!controller.signal.aborted) setPreviewError(error instanceof Error ? error.message : "暫時無法預覽簽核路徑。")
    } finally {
      if (!controller.signal.aborted) setPreviewing(false)
      previewRequest.current = null
    }
  }

  return (
    <>
      <LoadingFeedback message={loadingActors ? "正在讀取發起人…" : previewing ? "正在讀取簽核路徑…" : undefined} />
      <form onSubmit={submit} className={styles.stack} aria-busy={pending}>
        <ApprovalSelect label="發起人與身分" items={options} value={actorValueSelected} placeholder="選擇發起人"
          disabled={pending || !options.length} onValueChange={(value) => {
            setActorValue(value)
            setPreview(null)
            setPreviewError("")
          }} />
        {loadError && <>
          <p role="alert" className="notice error">{loadError}</p>
          <Button className={styles.action} type="button" onClick={() => {
            setLoadError("")
            setActorLoadAttempt((attempt) => attempt + 1)
          }}>重新讀取發起人</Button>
        </>}
        {actors?.length === 0 && <p className={styles.meta}>這個單位目前沒有可預覽的發起身分。</p>}
        {!loadError && options.length > 0 && <div className={styles.actions}>
          <Button type="submit" className={styles.action} data-primary="true"
            disabled={!selectedActor || pending}>預覽流程</Button>
        </div>}
        {previewError && <p role="alert" className="notice error">{previewError}</p>}
      </form>
      {preview && <div className={styles.stack}>
        <p role="status">{preview.unit} · {preview.initiator} · {approvalRoleLabel(preview.initiatorRole)}</p>
        {preview.blockReason && <p className={styles.warning}>{preview.blockReason}</p>}
        <ApprovalSteps steps={preview.steps} />
      </div>}
    </>
  )
}
