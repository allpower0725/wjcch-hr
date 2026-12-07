export const revokeNoteLimit = 200
export const lineBindingPageSize = 50

export const revokeReasons = [
  { value: "device_change", label: "更換手機或 LINE 帳號" },
  { value: "wrong_person", label: "綁錯人" },
  { value: "resigned", label: "離職" },
  { value: "other", label: "其他" },
] as const
export type RevokeReason = (typeof revokeReasons)[number]["value"]

export const eventTypeLabels = {
  bound: "完成綁定",
  revoked: "解除綁定",
  match_failed: "驗證失敗",
  locked: "驗證鎖定",
} as const
export type LineBindingEventType = keyof typeof eventTypeLabels

export const failureReasonLabels: Record<string, string> = {
  unknown_id: "查無此身分證字號（或居留證號）",
  birth_date_mismatch: "出生日期不符",
  birth_date_missing: "員工主檔缺少出生日期",
  ineligible: "員工已離職，不可綁定",
}

export type Employment = "active" | "on_leave" | "resigned"
export const employmentLabels: Record<Employment, string> = { active: "在職", on_leave: "留職停薪", resigned: "離職" }

export type LineBindingEmployee = {
  employeeId: number
  employeeNo: string
  name: string
  unit: string
  employment: Employment
  hasNationalId: boolean
  hasBirthDate: boolean
  binding: { id: string; boundAt: string; lineTail: string } | null
}
export type LineBindingOverview = { viewerId: number; employees: LineBindingEmployee[] }
export type LineBindingError = { status: number; error: string; field?: "reason" | "note" }
export type LineBindingResult = LineBindingOverview | LineBindingError

type Person = { id: number; employeeNo: string; name: string }
export type LineBindingEvent = {
  id: number
  occurredAt: string
  type: LineBindingEventType
  reason: string | null
  note: string | null
  lineTail: string
  employee: (Person & { unit: string }) | null
  actor: Person | null
}
export type LineBindingEventPage = { events: LineBindingEvent[]; nextCursor: number | null }
export type LineBindingEventsResult = LineBindingEventPage | LineBindingError

export type LineBindingEventFilter = { type: LineBindingEventType | null; employeeId: number | null }
export type LineBindingRequest =
  | ({ action: "events"; before: number | null } & LineBindingEventFilter)
  | { action: "revoke"; bindingId: string; reason: RevokeReason; note: string | null }

export const listFilters = [
  { value: "all", label: "全部" },
  { value: "bound", label: "已綁定" },
  { value: "unbound", label: "未綁定" },
  { value: "incomplete", label: "資料不齊" },
  { value: "resigned", label: "離職仍綁定" },
] as const
export type ListFilter = (typeof listFilters)[number]["value"]

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const identifier = (value: unknown) =>
  value === undefined || value === null ? null
    : typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

export const isRevokeReason = (value: unknown): value is RevokeReason =>
  revokeReasons.some((reason) => reason.value === value)

export const isEventType = (value: unknown): value is LineBindingEventType =>
  typeof value === "string" && Object.hasOwn(eventTypeLabels, value)

export const noteLength = (note: string) => Array.from(note.trim()).length

export function parseLineBindingRequest(value: unknown): LineBindingRequest | undefined {
  if (!record(value)) return
  if (value.action === "events") {
    const type = value.type === undefined || value.type === null ? null : isEventType(value.type) ? value.type : undefined
    const employeeId = identifier(value.employeeId)
    const before = identifier(value.before)
    if (type === undefined || employeeId === undefined || before === undefined) return
    return { action: "events", type, employeeId, before }
  }
  if (value.action === "revoke") {
    const { bindingId, reason, note } = value
    if (typeof bindingId !== "string" || !uuidPattern.test(bindingId) || !isRevokeReason(reason)) return
    if (note !== undefined && note !== null && typeof note !== "string") return
    const trimmed = note?.trim() || null
    if (trimmed && noteLength(trimmed) > revokeNoteLimit) return
    return { action: "revoke", bindingId: bindingId.toLowerCase(), reason, note: trimmed }
  }
}

export const isIncomplete = (person: LineBindingEmployee) => !person.hasNationalId || !person.hasBirthDate

export function matchesFilter(person: LineBindingEmployee, filter: ListFilter) {
  switch (filter) {
    case "all": return true
    case "bound": return person.binding !== null
    case "unbound": return person.binding === null
    case "incomplete": return isIncomplete(person)
    case "resigned": return person.employment === "resigned" && person.binding !== null
  }
}

const searchable = (value: string) => value.normalize("NFKC").toLocaleLowerCase("zh-TW").replace(/\s+/g, "")

export function matchesSearch(person: LineBindingEmployee, query: string) {
  const term = searchable(query)
  return !term || [person.name, person.employeeNo, person.unit].some((field) => searchable(field).includes(term))
}

export function filterCounts(employees: LineBindingEmployee[], query = "") {
  const found = employees.filter((person) => matchesSearch(person, query))
  return Object.fromEntries(listFilters.map(({ value }) => [value, found.filter((person) => matchesFilter(person, value)).length])) as
    Record<ListFilter, number>
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

export function lineBindingTime(value: string) {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}

export function missingData(person: Pick<LineBindingEmployee, "hasNationalId" | "hasBirthDate">) {
  return [!person.hasNationalId && "身分證字號", !person.hasBirthDate && "出生日期"].filter((item): item is string => Boolean(item))
}
