import {
  changeFieldLabels, contactIssues, educationIssues, licenseIssues, managerRoleLabels, normalizeContact, normalizeEducation,
  normalizeLicenses, parseEducation, parseLicense, parseList, type ContactInput, type EducationInput, type EmployeeIssues,
  type EmployeeSaveError, type LicenseInput, type ManagerRole,
} from "./employee-maintenance"
import type { MyProfile } from "./profile"
import type { CorrectionCase, CorrectionStatus } from "./punch-correction"
import { approvalCaseId } from "./roster-approval"

/** The parts of 我的資料 an employee may ask to change; each is a request of its own. */
export type ProfileSection = "contact" | "education" | "licenses"
export const profileSections: ProfileSection[] = ["contact", "education", "licenses"]
export const profileSectionLabels: Record<ProfileSection, string> = { contact: "聯絡方式", education: "學歷", licenses: "證照" }

export const contactFields = ["mobilePhone", "phoneArea", "phoneNumber", "phoneExt", "email", "addressCity",
  "addressDistrict", "addressDetail"] as const satisfies readonly (keyof ContactInput)[]
export type ContactField = (typeof contactFields)[number]
export type ContactValue = ContactInput
/** A license as a sent request keeps it, with the type's name at the time; the page sends only the type. */
export type LicenseValue = LicenseInput & { name?: string }
export type SectionValue = { contact: ContactValue; education: EducationInput[]; licenses: LicenseValue[] }

/** A request's state as 我的資料 shows it; a withdrawn request is not shown. */
export type ProfileStatus = Exclude<CorrectionStatus, "withdrawn">
export const profileStatusLabels: Record<ProfileStatus, string> = {
  submitted: "審核中", approved: "已生效", returned: "已退回", rejected: "未通過",
}

/** The latest request of one section: what it asked and where it stands, with the reason of a return or rejection. */
export type ProfileRequest<S extends ProfileSection = ProfileSection> = {
  caseId: string
  status: ProfileStatus
  submittedAt: string
  closedAt: string | null
  reviewer: string | null
  reason: string | null
  blockReason: string | null
  before: SectionValue[S]
  after: SectionValue[S]
  note: string | null
  canWithdraw: boolean
  canResubmit: boolean
}
export type ProfileRequests = { [S in ProfileSection]: ProfileRequest<S> | null }

/** Who would review a request sent now; nobody named while the hospital step waits for someone to take it. */
export type ProfileReviewer = {
  name: string | null
  title: string | null
  unit: string
  role: ManagerRole | null
  hospital: boolean
  self: boolean
  blockReason: string | null
}
export type LicenseTypeOption = { id: number; name: string }
export type ProfileChangeState = {
  requests: ProfileRequests
  licenseTypes: LicenseTypeOption[]
  reviewer: ProfileReviewer | null
}

export type ProfileSubmit = {
  [S in ProfileSection]: { action: "profileSubmit"; section: S; value: SectionValue[S]; note?: string; previousCaseId?: string }
}[ProfileSection]
export type ProfilePost = ProfileSubmit | { action: "profileWithdraw"; caseId: string }
export type ProfileFailure = EmployeeSaveError

/** What a request asked, as 主管簽核 shows it. */
export type ProfileBody = {
  [S in ProfileSection]: { section: S; before: SectionValue[S]; after: SectionValue[S]; note: string | null; appliedAt: string | null }
}[ProfileSection]

/** A request as a card in 主管簽核. */
export type ProfileCard = {
  caseId: string
  applicant: string
  employeeNo: string
  unit: string
  section: ProfileSection
  submittedAt: string
  closedAt: string | null
  status: CorrectionStatus
  blockReason: string | null
}
export type ProfileInbox = { waiting: ProfileCard[]; notices: ProfileCard[]; recent: ProfileCard[] }
/** One request as the viewer may see it: the shared case with what it asked. */
export type ProfileCase = Omit<CorrectionCase, "type" | "correction"> & { type: "profile_change"; profile: ProfileBody }

export const profileNoteLimit = 200

/** One section of the record in the shape the request sends. */
export function sectionValue<S extends ProfileSection>(profile: MyProfile, section: S): SectionValue[S] {
  const values: SectionValue = {
    contact: Object.fromEntries(contactFields.map((field) => [field, profile[field]])) as ContactValue,
    education: profile.education.map(({ id, school, major, highest }) => ({ id, school, major, highest })),
    licenses: profile.licenses.map(({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry }) =>
      ({ id, licenseTypeId, certificateNo, validFrom, validTo, noExpiry })),
  }
  return values[section]
}

/** The section as the database stores it: trimmed, plain, empty as null; a license without expiry has no end date. */
export function normalizeSection<S extends ProfileSection>(section: S, value: SectionValue[S]): SectionValue[S] {
  const normalize: { [K in ProfileSection]: (value: SectionValue[K]) => SectionValue[K] } = {
    contact: normalizeContact, education: normalizeEducation, licenses: normalizeLicenses,
  }
  return (normalize[section] as (value: SectionValue[S]) => SectionValue[S])(value)
}

/** The rules 員工資料維護 checks, for a normalized section, keyed like its form. */
export function sectionIssues<S extends ProfileSection>(section: S, value: SectionValue[S]): EmployeeIssues {
  if (section === "contact") return contactIssues(value as ContactValue)
  if (section === "education") return educationIssues(value as EducationInput[])
  return licenseIssues(value as LicenseValue[])
}

const educationParts = ["school", "major", "highest"] as const satisfies readonly (keyof EducationInput)[]
const licenseParts = ["licenseTypeId", "certificateNo", "validFrom", "validTo", "noExpiry"] as const satisfies
  readonly (keyof LicenseInput)[]

/** A section in a form that compares regardless of row order and of license type names, like the database does. */
function canonical(section: ProfileSection, value: SectionValue[ProfileSection]) {
  if (section === "contact") return JSON.stringify(contactFields.map((field) => (value as ContactValue)[field]))
  const parts: readonly string[] = section === "education" ? educationParts : licenseParts
  const rows = (value as (EducationInput | LicenseValue)[]).map((row) => ({
    id: row.id, text: JSON.stringify(parts.map((part) => (row as Record<string, unknown>)[part] ?? null)),
  }))
  rows.sort((left, right) => (left.id ?? Infinity) - (right.id ?? Infinity) || (left.text < right.text ? -1 : left.text > right.text ? 1 : 0))
  return JSON.stringify(rows.map((row) => [row.id, row.text]))
}

/** Whether two normalized values of a section are the same request. */
export function sameSection<S extends ProfileSection>(section: S, left: SectionValue[S], right: SectionValue[S]) {
  return canonical(section, left) === canonical(section, right)
}

export type ContactChange = { field: ContactField; label: string; before: string | null; after: string | null }

/** Each contact field that differs, in the form's order. */
export function contactChanges(before: ContactValue, after: ContactValue): ContactChange[] {
  return contactFields.filter((field) => before[field] !== after[field])
    .map((field) => ({ field, label: changeFieldLabels[field], before: before[field], after: after[field] }))
}

export type RowChange<T> = { kind: "kept" | "changed" | "added" | "removed"; before?: T; after?: T; parts: string[] }

/** Rows paired by id in the order asked, then the rows removed; a changed row names the parts that differ. */
export function rowChanges<T extends { id: number | null }>(before: T[], after: T[], parts: readonly (keyof T & string)[]) {
  const stored = new Map(before.flatMap((row) => row.id === null ? [] : [[row.id, row] as const]))
  const kept = new Set<number>()
  const changes: RowChange<T>[] = after.map((row) => {
    const old = row.id === null ? undefined : stored.get(row.id)
    if (!old || row.id === null) return { kind: "added", after: row, parts: [] }
    kept.add(row.id)
    const differ = parts.filter((part) => (old[part] ?? null) !== (row[part] ?? null))
    return { kind: differ.length ? "changed" : "kept", before: old, after: row, parts: differ }
  })
  for (const row of before) if (row.id === null || !kept.has(row.id)) changes.push({ kind: "removed", before: row, parts: [] })
  return changes
}

export const educationChangeParts = educationParts
export const licenseChangeParts = licenseParts

/** Who reviews a request sent now, as the form's last line says it. */
export function reviewerLine(reviewer: ProfileReviewer | null) {
  if (!reviewer) return "尚未設定所屬單位，無法送出申請。"
  const role = reviewer.role && managerRoleLabels[reviewer.role]
  if (reviewer.self) return `您是院級${role ?? "主管"}，送出後立即生效`
  if (!reviewer.name || !role) return `送出後由院級審核，${reviewer.blockReason ?? "院級承接人待分派。"}`
  return `送出後由 ${reviewer.name}（${reviewer.hospital ? "院級" : reviewer.unit}${role}）審核`
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const allowed = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key))
const text = (value: unknown): value is string | null => value === null || (typeof value === "string" && value.length <= 2000)

/** The note as the database keeps it: spaces, tabs, line breaks and full-width spaces trimmed from both ends. */
export const trimProfileNote = (value: string) => value.replace(/^[ \t\r\n　]+|[ \t\r\n　]+$/g, "")

function parseContact(value: unknown): ContactValue | undefined {
  if (!record(value) || !allowed(value, contactFields)) return
  if (!contactFields.every((field) => field in value && text(value[field]))) return
  return Object.fromEntries(contactFields.map((field) => [field, value[field]])) as ContactValue
}

/** A request from 我的資料 with every value of its JSON type, or null; the database checks the values. */
export function parseProfilePost(value: unknown): ProfilePost | null {
  if (!record(value)) return null
  if (value.action === "profileWithdraw") {
    return allowed(value, ["action", "caseId"]) && approvalCaseId(value.caseId) ? { action: "profileWithdraw", caseId: value.caseId } : null
  }
  if (value.action !== "profileSubmit" || !allowed(value, ["action", "section", "value", "note", "previousCaseId"])) return null
  const { section, note, previousCaseId } = value
  if (note !== undefined && note !== null && typeof note !== "string") return null
  const trimmed = typeof note === "string" ? trimProfileNote(note) : ""
  if (Array.from(trimmed).length > profileNoteLimit) return null
  if (previousCaseId !== undefined && !approvalCaseId(previousCaseId)) return null
  const extra = { ...(trimmed && { note: trimmed }), ...(previousCaseId !== undefined && { previousCaseId }) }
  if (section === "contact") {
    const contact = parseContact(value.value)
    return contact ? { action: "profileSubmit", section, value: contact, ...extra } : null
  }
  if (section === "education") {
    const rows = parseList(value.value, parseEducation)
    return rows ? { action: "profileSubmit", section, value: rows, ...extra } : null
  }
  if (section === "licenses") {
    const rows = parseList(value.value, parseLicense)
    return rows ? { action: "profileSubmit", section, value: rows, ...extra } : null
  }
  return null
}
