/** What the page lists, and the tables behind each card with the name of what they hold. */
export const initializationGroups = [
  {
    title: "班表與班表簽核",
    tables: {
      roster_version: "班表版本",
      roster_day: "每日班表",
      roster_shift_segment: "每日班次時段",
      roster_unit_plan: "全單位排班的編輯",
      roster_auto_run: "自動排班的草稿",
      roster_member_submission: "個人送件",
      roster_member_submission_event: "個人送件歷程",
      roster_approval_case: "單位簽核案件",
      roster_approval_case_member: "案件納入的個人送件",
      roster_approval_step: "簽核與知會關卡",
      roster_approval_event: "簽核與知會歷程",
      roster_approval_dependency: "舊版案件相依關係",
    },
  },
  {
    title: "補打卡、請假、調班與加班",
    tables: {
      punch_correction: "補打卡",
      punch_correction_break: "中間時段補打卡",
      leave_request: "請假",
      leave_substitute: "代班",
      leave_cancellation: "銷假",
      shift_swap: "調班",
      overtime_request: "加班",
      overtime_correction: "加班補打卡",
    },
  },
  {
    title: "上列申請的簽核紀錄",
    tables: {
      approval_case: "案件",
      approval_case_step: "關卡",
      approval_case_event: "歷程",
    },
  },
  { title: "特休與補休起始餘額", tables: { annual_leave_opening: "特休", comp_leave_opening: "補休" } },
  {
    title: "發信紀錄",
    tables: {
      email_run: "檢查",
      email_message: "信件",
      email_notification: "通知事項",
    },
  },
  {
    title: "LINE 通知紀錄",
    tables: {
      line_run: "檢查",
      line_message: "訊息",
      line_notification: "通知事項",
    },
  },
] as const

type TablesOf<Group> = Group extends { tables: infer Tables } ? keyof Tables : never
export type InitializationGroup = (typeof initializationGroups)[number]["title"]
export type InitializationTable = TablesOf<(typeof initializationGroups)[number]>
export type InitializationCounts = Record<InitializationTable, number>
export type InitializationResult = { counts: InitializationCounts } |
  { status: number; error: string; counts?: InitializationCounts }

export const initializationTables = initializationGroups.flatMap((group) => Object.keys(group.tables)) as InitializationTable[]

export function isInitializationCounts(value: unknown): value is InitializationCounts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const counts = value as Record<string, unknown>
  return Object.keys(counts).length === initializationTables.length && initializationTables.every((table) => {
    const count = counts[table]
    return Object.hasOwn(counts, table) && typeof count === "number" && Number.isSafeInteger(count) && count >= 0
  })
}

/** Each card of the page: its total, and the parts that hold records. */
export function initializationSummary(counts: InitializationCounts) {
  return initializationGroups.map((group) => {
    const parts = Object.entries(group.tables).map(([table, name]) => ({ name, count: counts[table as InitializationTable] }))
    return {
      title: group.title,
      total: parts.reduce((total, part) => total + part.count, 0),
      parts: parts.filter((part) => part.count > 0),
    }
  })
}

export function initializationTotal(counts: InitializationCounts) {
  return initializationTables.reduce((total, table) => total + counts[table], 0)
}
