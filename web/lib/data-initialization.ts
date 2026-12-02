export const rosterInitializationTables = {
  roster_version: "班表版本",
  roster_day: "每日班表",
  roster_shift_segment: "每日班次時段",
  roster_member_submission: "個人送件",
  roster_member_submission_event: "個人送件歷程",
  roster_approval_case: "單位簽核案件",
  roster_approval_case_member: "案件納入的個人送件",
  roster_approval_step: "簽核與知會關卡",
  roster_approval_event: "簽核與知會歷程",
  roster_approval_dependency: "舊版案件相依關係",
} as const

type RosterTable = keyof typeof rosterInitializationTables
export type RosterInitializationCounts = Record<RosterTable, number>
export type RosterInitializationResult = { counts: RosterInitializationCounts } |
  { status: number; error: string; counts?: RosterInitializationCounts }

export function isRosterInitializationCounts(value: unknown): value is RosterInitializationCounts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const counts = value as Record<string, unknown>
  const tables = Object.keys(rosterInitializationTables)
  return Object.keys(counts).length === tables.length && tables.every((table) => {
    const count = counts[table]
    return Object.hasOwn(counts, table) && typeof count === "number" && Number.isSafeInteger(count) && count >= 0
  })
}
