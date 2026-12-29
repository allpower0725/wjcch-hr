import type { AutoSetting } from "./auto-roster"
import type { AutoRun } from "./auto-roster-plan"
import type { LongLeave } from "./long-leave"
import type { AnnualPlan, CompPlan } from "./roster-days-off"
import { validRosterMonth, type RosterDay, type RosterShiftType } from "./roster-draft"
import type { RosterPerson, RosterUnit } from "./roster-db"
import { parseSheetChanges, type SheetBalance, type SheetChange, type SheetProblem, type UnitSheet } from "./unit-sheet"

export type ApprovalState = {
  members?: Record<number, ApprovalMemberState>
  /** Whether the viewer sends this unit's roster, and so may open 全單位排班. */
  canArrange?: boolean
  /** The unit's people in the order its sender keeps. */
  order?: number[] | null
  /** What is saved on 全單位排班 and not sent yet, only for whoever sends the unit. */
  unitPlan?: { people: number; days: number; savedAt: string; savedBy: string } | null
}

/** leave: approved 長假 covers the whole month, so there is no roster to send. */
export type ApprovalMemberStatus = "draft" | "submitted" | "returned" | "effective" | "leave"

export type ApprovalMemberState = {
  status: ApprovalMemberStatus
  canEdit: boolean
  canSubmit: boolean
  canWithdraw: boolean
  submissionId?: string | null
  reason?: string | null
  steps: ApprovalStep[]
  /** Approved 長假 in the month and the week either side of it. */
  longLeaves?: LongLeave[] | null
  /** Only for the person and whoever may edit their roster now. */
  annualLeave?: AnnualPlan | null
  compLeave?: CompPlan | null
}

export type ApprovalCard = {
  caseId: string
  unit: string
  month: string
  version: number
  status: string
  submittedAt: string
  submittedBy: string
  position: number | null
  assignee: string | null
  canReview: boolean
  canWithdraw: boolean
  notice: boolean
  blockReason: string | null
  /** The sender sent a newer roster, so this one is no longer approved. */
  replaced?: boolean
}

export type ApprovalDetail = ApprovalCard & {
  steps: ApprovalStep[]
  needsHospitalAction: boolean
  canReturn?: boolean
  workflowMode?: "aggregate" | "unit"
  initiatedBy: string | null
  initiatorRole: string | null
  events: ApprovalEvent[]
  days: { id: string; employee: string; date: string; shift: string; note: string | null; times: [string, string][] }[]
}

export type ApprovalEvent = {
  id: string
  actor: string
  actorId?: number
  action: string
  at: string
  reason: string | null
  operatorId?: number
  operatedBy?: string
  operatorNo?: string
}

export type HospitalAction = "approve" | "notify"
export type HospitalRecipient = { employee: string; title: string | null }
export type ApprovalStep = {
  position: number
  employee: string | null
  title: string | null
  action: HospitalAction | "decide" | "confirm"
  status: string
  /** The names of the step's units; null when none of them can be found any more. */
  units: string[] | null
  departmentIds?: number[]
  roles?: string[]
  current?: boolean
}
export type ApprovalPost =
  | { action: "withdraw"; caseId: string }
  | { action: "memberSubmit"; unitId: number; employeeId: number; month: string; revision: number }
  | { action: "memberWithdraw"; submissionId: string }
  | { action: "aggregate"; scope: "unit"; unitId: number; month: string; batchKey?: string; hospitalAction?: HospitalAction;
      approveOnSubmit?: true; reason?: string }
  | { action: "returnMember"; submissionId: string; reason: string }
  | { action: "approve"; caseId: string; position: number; reason: string; hospitalAction?: HospitalAction }
  | { action: "return" | "reject"; caseId: string; position: number; reason: string }
  | { action: "unitSave"; unitId: number; month: string; revision: number; changes: SheetChange[]; keys: Record<string, string> }
  /** revision: that of the kept changes the sender saw, which sending removes. A page from before it was asked for leaves it out. */
  | { action: "unitSend"; unitId: number; month: string; baseKey: string; revision?: number; changes: SheetChange[]; hospitalAction?: HospitalAction;
      approveOnSubmit?: true; reason?: string }
  | { action: "unitOrder"; unitId: number; month: string; employeeIds: number[] }
export type ApprovalRequest = ApprovalPost
  | { action: "reviewAccess" }
  | { action: "reviewUnits"; month: string }
  | { action: "reviewMonth"; month: string; unitId: number; caseId?: string }
  | { action: "reviewCase"; caseId: string }
  | { action: "reviewInbox" }
  | { action: "state"; unitId: number; month: string }
  | { action: "unitSheet"; unitId: number; month: string }
  | { action: "autoRead"; unitId: number; month: string; history?: true }
  | { action: "autoSetting"; unitId: number; month: string; revision: number; setting: AutoSetting }
  | { action: "autoRun"; unitId: number; month: string; run: AutoRun }
  | { action: "queue"; month?: string }
  | { action: "detail"; caseId: string }
/** stale and problems come with 全單位排班: the sheet changed since it was opened, or cells keep it from being sent. */
export type ApprovalFailure = { error: string; status: number; stale?: boolean; problems?: SheetProblem[] }

export type ReviewUnitStatus = Exclude<ApprovalMemberStatus, "leave"> | "ready" | "awaitingUnit"
export type ReviewUnit = RosterUnit & { status?: ReviewUnitStatus; received?: number; total?: number; batchSize?: number }

/** A month with roster work waiting on the viewer: units ready to send and cases at their step, not notices. */
export type WaitingMonth = { month: string; count: number }

export type ReviewIndex = {
  canOpen: boolean
  /** Every month with roster work waiting on the viewer, earliest first, whichever month was asked for. */
  waitingMonths: WaitingMonth[]
  units: ReviewUnit[]
  cards: (ApprovalCard & { sourceUnits: string[] })[]
}

export type ReviewCase = Omit<ApprovalDetail, "days"> & { units: ReviewUnit[] }

/** A unit with personal rosters ready to send in one month. */
export type InboxUnit = {
  kind: "unit"; unitId: number; unit: string; month: string; batchSize: number; received: number; total: number
  since: string
}
/** A unit roster case in one of the 班表 tab's lists; at is when it reached the list, lastAction what the viewer did. */
export type InboxCase = ApprovalCard & {
  kind?: "case"; sourceUnits: string[]; at: string; lastAction?: "submit" | "approve" | "return" | "reject"
}
export type InboxItem = InboxUnit | (InboxCase & { kind: "case" })
/** 主管簽核's 班表 tab, across every month: what waits on the viewer, the notices of the last 30 days and the cases
 * they handled in the last 30 days. */
export type ReviewInbox = { waiting: InboxItem[]; notices: InboxCase[]; recent: InboxCase[] }

export type ReviewMonth = {
  unit: RosterUnit
  people: (RosterPerson & { status: ApprovalMemberStatus; returnSubmissionId?: string;
    /** Hours free before the 特休假 and 補休假 shown, as they are today. */
    annualLeave: SheetBalance; compLeave: SheetBalance })[]
  days: RosterDay[]
  elsewhere?: UnitSheet["elsewhere"]
  /** Approved 長假 in the month. */
  longLeaves?: LongLeave[]
  shifts: RosterShiftType[]
  caseId: string | null
  assignedCaseId: string | null
  stage: {
    unitId: number
    status: ReviewUnitStatus
    caseId: string | null
    canSubmit: boolean
    canApproveOnSubmit?: boolean
    batchSize?: number
    batchKey?: string | null
    needsHospitalAction: boolean
    hospitalRecipient?: HospitalRecipient | null
    reason: string | null
    /** Sending stops the approval of the case before. */
    replaces?: boolean
  } | null
  before: UnitSheet["before"]
  /** Only 值班 on shifts wholly on leave. */
  leaveDays: UnitSheet["leaveDays"]
  wholeLeaveDays: UnitSheet["wholeLeaveDays"]
  rules?: UnitSheet["rules"]
  /** The days a unit's case changes in the roster in force. */
  changes?: { employeeId: number; date: string; before: RosterDay | null; after: RosterDay | null }[]
}

const integer = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= 2147483647
export const approvalCaseId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n

const contentKey = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
const contentKeys = (value: unknown): value is Record<string, string> => value !== null && typeof value === "object" &&
  !Array.isArray(value) && Object.entries(value).every(([id, key]) => /^[1-9][0-9]{0,9}$/.test(id) && contentKey(key))

export const isHospitalAction = (value: unknown): value is HospitalAction => value === "approve" || value === "notify"

/** The roster work waiting on the viewer across every month, for the 班表 tab. */
export const rosterWaitingTotal = (waiting: WaitingMonth[]) => waiting.reduce((total, item) => total + item.count, 0)

/** A roster month as the 班表 tab names it, e.g. 2027 年 1 月. */
// Written out rather than taken from attendance's monthLabel, which would close an import cycle through 請假.
export const rosterMonthLabel = (month: string) => `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`

/** Where a 班表 item opens: a unit ready to send by its month, a case by its number; the formats 通知信 links use. */
export const rosterInboxHref = (item: InboxUnit | InboxCase) => item.kind === "unit"
  ? `/approvals?month=${item.month}&unit=${item.unitId}`
  : `/approvals?case=${item.caseId}`

/** A roster case is named by the units it carries, or by its own unit when none can be found any more. */
export const rosterCaseUnits = (card: Pick<InboxCase, "sourceUnits" | "unit">) =>
  card.sourceUnits.length ? card.sourceUnits.join("、") : card.unit

export function parseApprovalPost(value: unknown): ApprovalPost | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return
  const { action, scope, unitId, employeeId, month, revision, caseId, submissionId, position, reason, hospitalAction,
    batchKey, approveOnSubmit, changes, keys, baseKey, employeeIds } =
    value as Record<string, unknown>
  if (action === "memberSubmit" && integer(unitId, 1) && integer(employeeId, 1) &&
      validRosterMonth(month) && integer(revision, 0)) {
    return { action, unitId, employeeId, month, revision }
  }
  if (action === "memberWithdraw" && approvalCaseId(submissionId)) return { action, submissionId }
  if (action === "aggregate" && scope === "unit" && integer(unitId, 1) && validRosterMonth(month) &&
      (hospitalAction === undefined || isHospitalAction(hospitalAction)) &&
      (batchKey === undefined || (typeof batchKey === "string" && /^[0-9a-f]{32}$/.test(batchKey)))) {
    if (approveOnSubmit !== undefined) {
      if (approveOnSubmit !== true || batchKey === undefined || hospitalAction !== undefined ||
          (reason !== undefined && (typeof reason !== "string" || Array.from(reason).length > 500))) return
      return { action, scope, unitId, month, batchKey, approveOnSubmit, reason: reason?.trim() }
    }
    return { action, scope, unitId, month, batchKey, hospitalAction }
  }
  if (action === "unitSave" || action === "unitSend" || action === "unitOrder") {
    if (!integer(unitId, 1) || !validRosterMonth(month)) return
    if (action === "unitOrder") {
      return Array.isArray(employeeIds) && employeeIds.length > 0 && employeeIds.length <= 1000 &&
        employeeIds.every((id): id is number => integer(id, 1)) && new Set(employeeIds).size === employeeIds.length
        ? { action, unitId, month, employeeIds } : undefined
    }
    const cells = parseSheetChanges(changes, month)
    if (!cells) return
    if (action === "unitSave") {
      return integer(revision, 0) && contentKeys(keys) ? { action, unitId, month, revision, changes: cells, keys } : undefined
    }
    if (!contentKey(baseKey) || (revision !== undefined && !integer(revision, 0))) return
    const sheet = { action: "unitSend" as const, unitId, month, baseKey, ...revision !== undefined && { revision }, changes: cells }
    if (approveOnSubmit !== undefined) {
      return approveOnSubmit === true && hospitalAction === undefined &&
        (reason === undefined || (typeof reason === "string" && Array.from(reason).length <= 500))
        ? { ...sheet, approveOnSubmit, reason: reason?.trim() } : undefined
    }
    return hospitalAction === undefined || isHospitalAction(hospitalAction)
      ? { ...sheet, hospitalAction } : undefined
  }
  if (action === "returnMember" && approvalCaseId(submissionId) &&
      typeof reason === "string" && reason.trim() && Array.from(reason).length <= 500) {
    return { action, submissionId, reason: reason.trim() }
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
}

export const approvalStatusLabels: Record<string, string> = {
  draft: "草稿", submitted: "簽核中", effective: "已生效", withdrawn: "已取回", returned: "已退回",
  rejected: "已駁回", superseded: "已由新版取代", waiting: "待處理", approved: "已核准", notified: "已知會",
  current: "處理中", pending: "待處理", aggregated: "已彙整", ready: "可送出", skipped: "已略過", confirmed: "已同意",
  declined: "不同意",
}
export const approvalActionLabels: Record<string, string> = {
  submit: "送出", withdraw: "取回", approve: "核准", return: "退回", reject: "駁回", effective: "生效", notify: "知會",
  reopen: "重開上層關卡", replace: "已由新版取代", confirm: "同意", decline: "不同意", cancel: "取消申請",
  memberSubmit: "送出班表", memberWithdraw: "取回", aggregate: "送出單位班表", returnMember: "退回",
  unitSave: "儲存", unitSend: "送出簽核", unitOrder: "調整順序",
}

export const reviewUnitStatusLabels: Record<ReviewUnitStatus, string> = {
  draft: "尚無可送出班表", ready: "可送出", awaitingUnit: "待單位送出", submitted: "簽核中", returned: "已退回", effective: "已生效",
}
export const approvalMemberStatusLabels: Record<ApprovalMemberStatus, string> = {
  draft: "未送出", submitted: "已送出", returned: "已退回", effective: "已生效", leave: "整月長假",
}
export const approvalStepActionLabels: Record<ApprovalStep["action"], string> = {
  approve: "簽核", notify: "知會", decide: "待前一關決定簽核或知會", confirm: "確認",
}

/** 待簽核, 簽核 · 目前關卡, 知會 · 已知會; the colleague's step reads 待確認 until it agrees or declines. */
export function approvalStepLabel(step: ApprovalStep, aggregation?: boolean) {
  const current = step.current || step.status === "current"
  const actionLabel = aggregation && step.action === "approve" && step.departmentIds && !step.departmentIds.includes(1)
    ? "彙整" : approvalStepActionLabels[step.action]
  const statusLabel = current ? "目前關卡" : step.action !== "decide" && step.employee ? approvalStatusLabels[step.status] : undefined
  if (!current && (step.action === "approve" || step.action === "confirm") && step.status === "waiting" && step.employee) {
    return `待${actionLabel}`
  }
  return [actionLabel, statusLabel].filter(Boolean).join(" · ")
}

export function approvalRoleLabel(role: string) {
  switch (role) {
    case "employee":
    case "staff": return "一般員工"
    case "head": return "主管"
    case "acting": return "代理簽核"
    case "deputy": return "院級主管"
    default: return role
  }
}
