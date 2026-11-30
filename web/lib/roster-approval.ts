import { validRosterMonth } from "./roster-draft"

export type ApprovalState = {
  versionId: string | null
  revision: number
  status: "draft" | "submitted" | "effective"
  caseId: string | null
  late: boolean
  dueDate: string
  responsible: string | null
  isSubmitter: boolean
  canSubmit: boolean
  canWithdraw: boolean
  canReview: boolean
  missingUnits: string[]
  blockReason: string | null
  lastReturn: string | null
}

export type ApprovalCard = {
  caseId: string
  unit: string
  month: string
  version: number
  status: string
  submittedAt: string
  submittedBy: string
  late: boolean
  position: number | null
  assignee: string | null
  canReview: boolean
  canWithdraw: boolean
  notice: boolean
  blockReason: string | null
}

export type ApprovalDetail = ApprovalCard & {
  steps: ApprovalStep[]
  needsHospitalAction: boolean
  initiatedBy: string | null
  initiatorRole: string | null
  events: { id: string; actor: string; action: string; at: string; reason: string | null }[]
  days: { id: string; employee: string; date: string; shift: string; note: string | null; times: [string, string][] }[]
}

export type HospitalAction = "approve" | "notify"
export type ApprovalStep = {
  position: number
  employee: string | null
  title: string | null
  action: HospitalAction | "decide"
  status: string
  units: string[]
  roles?: string[]
}
export type ApprovalUnit = {
  unitId: number
  unit: string
}
export type ApprovalPolicy = ApprovalUnit & {
  hospitalManagerId: number | null
  needsReview: boolean
}
export type HospitalManager = { id: number; name: string; title: string | null }
export type ApprovalPreviewActor = {
  id: number
  name: string
  title: string | null
  role: string
  departmentId: number | null
  department?: string | null
}
export type ApprovalPreviewActors = { actors: ApprovalPreviewActor[] }
export type ApprovalPreview = {
  unit: string
  initiator: string
  initiatorRole: string
  steps: ApprovalStep[]
  blockReason: string | null
}
export type ApprovalQueue = {
  admin: boolean
  manager: boolean
  cards: ApprovalCard[]
  policies: ApprovalPolicy[]
  hospitalManagers: HospitalManager[]
  previewUnits: ApprovalUnit[]
}
export type ApprovalMutation =
  | { action: "submit"; unitId: number; month: string; revision: number }
  | { action: "withdraw"; caseId: string }
  | { action: "approve"; caseId: string; position: number; reason: string; hospitalAction?: HospitalAction }
  | { action: "return" | "reject"; caseId: string; position: number; reason: string }
  | { action: "policy"; unitId: number; hospitalManagerId: number }
export type ApprovalPost = ApprovalMutation
  | { action: "previewActors"; unitId: number }
  | { action: "preview"; unitId: number; initiatorId: number; initiatorDepartmentId?: number }
export type ApprovalRequest = ApprovalPost
  | { action: "state"; unitId: number; month: string }
  | { action: "queue" }
  | { action: "detail"; caseId: string }
export type ApprovalFailure = { error: string; status: number }

const integer = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= 2147483647
export const approvalCaseId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n

export const isHospitalAction = (value: unknown): value is HospitalAction => value === "approve" || value === "notify"

export function parseApprovalPost(value: unknown): ApprovalPost | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return
  const { action, unitId, month, revision, caseId, position, reason, hospitalAction, hospitalManagerId,
    initiatorId, initiatorDepartmentId } = value as Record<string, unknown>
  if (action === "submit" && integer(unitId, 1) && validRosterMonth(month) && integer(revision, 0)) {
    return { action, unitId, month, revision }
  }
  if (action === "withdraw" && approvalCaseId(caseId)) return { action, caseId }
  if ((action === "approve" || action === "return" || action === "reject") && approvalCaseId(caseId) &&
      integer(position, 1) && typeof reason === "string" && Array.from(reason).length <= 500) {
    if (action === "approve" && isHospitalAction(hospitalAction)) {
      return { action, caseId, position, reason: reason.trim(), hospitalAction }
    }
    if (hospitalAction !== undefined) return
    return { action, caseId, position, reason: reason.trim() }
  }
  if (action === "policy" && integer(unitId, 1) && integer(hospitalManagerId, 1)) {
    return { action, unitId, hospitalManagerId }
  }
  if (action === "previewActors" && integer(unitId, 1)) return { action, unitId }
  if (action === "preview" && integer(unitId, 1) && integer(initiatorId, 1) &&
      (initiatorDepartmentId === undefined || integer(initiatorDepartmentId, 1))) {
    return { action, unitId, initiatorId, initiatorDepartmentId }
  }
}

export const approvalStatusLabels: Record<string, string> = {
  draft: "草稿", submitted: "簽核中", effective: "已生效", withdrawn: "已取回", returned: "已退回",
  rejected: "已駁回", superseded: "已替換", waiting: "待處理", approved: "已核准", notified: "已知會",
}
export const approvalActionLabels: Record<string, string> = {
  submit: "送出", withdraw: "取回", approve: "核准", return: "退回", reject: "駁回", effective: "生效", notify: "知會", policy: "儲存設定",
}
export const approvalStepActionLabels: Record<ApprovalStep["action"], string> = {
  approve: "簽核", notify: "知會", decide: "待前一關決定簽核或知會",
}

export function approvalRoleLabel(role: string) {
  switch (role) {
    case "employee":
    case "staff": return "一般員工"
    case "head": return "主管"
    case "acting": return "代理主管"
    case "deputy": return "院級主管"
    default: return role
  }
}
