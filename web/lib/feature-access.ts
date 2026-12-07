export const accessNoteLimit = 200

/** Levels a feature can grant by default, in the order the page lists them. */
export const accessLevels = ["executive", "department", "admin"] as const
export type AccessLevel = (typeof accessLevels)[number]
export type HeldLevel = AccessLevel | "unit"

export const levelLabels: Record<HeldLevel, string> = {
  executive: "院級主管",
  department: "部級主管",
  admin: "系統管理者",
  unit: "單位主管",
}

export type Employment = "active" | "on_leave" | "resigned"
export const employmentLabels: Record<Employment, string> = { active: "在職", on_leave: "留職停薪", resigned: "離職" }

type Person = { employeeId: number; employeeNo: string; name: string }

export type AccessMember = Person & { unit: string; levels: AccessLevel[] }
export type AccessGrant = {
  grantId: number
  grantedAt: string
  note: string
  employee: Person & { unit: string; employment: Employment }
  grantedBy: Person
}
export type AccessEvent = {
  id: string
  type: "granted" | "revoked"
  at: string
  note: string
  employee: Person & { unit: string }
  actor: Person
}
export type AccessFeature = {
  key: string
  title: string
  description: string
  defaultLevels: AccessLevel[]
  allowGrant: boolean
  members: AccessMember[]
  grants: AccessGrant[]
  history: AccessEvent[]
}
export type AccessEmployee = Person & { unit: string; jobTitle: string | null; levels: HeldLevel[] }
export type AccessOverview = { viewerId: number; features: AccessFeature[]; employees: AccessEmployee[] }
export type AccessError = { status: number; error: string; field?: "note" | "employee" }
export type AccessResult = AccessOverview | AccessError

export type AccessRequest =
  | { action: "grant"; feature: string; employeeId: number; note: string }
  | { action: "revoke"; grantId: number; note: string }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const identifier = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined

/** Matches the database: surrounding white space, including the ideographic space, is dropped. */
export const trimNote = (note: string) => note.trim()
export const noteLength = (note: string) => Array.from(trimNote(note)).length
export const noteFits = (note: string) => noteLength(note) >= 1 && noteLength(note) <= accessNoteLimit

export function parseAccessRequest(value: unknown): AccessRequest | undefined {
  if (!record(value) || typeof value.note !== "string" || !noteFits(value.note)) return
  const note = trimNote(value.note)
  if (value.action === "grant") {
    const employeeId = identifier(value.employeeId)
    if (typeof value.feature !== "string" || !/^[a-z][a-z0-9_]{2,39}$/.test(value.feature) || !employeeId) return
    return { action: "grant", feature: value.feature, employeeId, note }
  }
  if (value.action === "revoke") {
    const grantId = identifier(value.grantId)
    return grantId ? { action: "revoke", grantId, note } : undefined
  }
}

/** Why an active employee cannot be granted the feature, or undefined when they can. */
export function grantBlocker(feature: AccessFeature, person: AccessEmployee) {
  const level = feature.defaultLevels.find((item) => person.levels.includes(item))
  if (level) return `已是${levelLabels[level]}，依職務可使用`
  if (feature.grants.some((grant) => grant.employee.employeeId === person.employeeId)) return "已個別指定"
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

export function accessTime(value: string) {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}
