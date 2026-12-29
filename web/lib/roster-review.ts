import type { ReviewMonth } from "./roster-approval"
import { rosterShiftFor } from "./roster-calendar"
import type { RosterEntry, RosterShiftType } from "./roster-draft"
import { handedInText, liveDetail, sheetBase, sheetRows, type SheetPerson, type SheetRow, type SheetStatus } from "./unit-sheet"

/** A unit's month under review as the sheet of 全單位排班 holds it: the people, their days, and the days before the change;
 * what another unit has in force stands where this one has nothing. */
export function reviewSheet({ people, days, elsewhere, changes, caseId }: Pick<ReviewMonth, "people" | "days" | "elsewhere" | "changes" | "caseId">) {
  // As in 全單位排班, a roster given back to someone is theirs again until they send it.
  const back = new Set(caseId ? [] : people.filter((person) => person.status === "returned").map((person) => person.employeeId))
  const own = sheetBase({ days: days.filter((day) => !back.has(day.employeeId)), elsewhere })
  const rows = new Map<number, SheetRow>(people.map(({ employeeId }) => [employeeId, own.get(employeeId) ?? new Map()]))
  const reference = new Map(rows)
  // Not yet in force, a day differs from the other unit's that still is.
  const force = sheetRows((elsewhere ?? []).filter((day) => day.effective))
  for (const [employeeId, row] of force) {
    if (reference.has(employeeId)) reference.set(employeeId, new Map([...reference.get(employeeId)!, ...row]))
  }
  const before = sheetRows((changes ?? []).flatMap((change) => change.before ?? []))
  for (const { employeeId, date } of changes ?? []) {
    const row = new Map(reference.get(employeeId))
    const entry = before.get(employeeId)?.get(date) ?? force.get(employeeId)?.get(date)
    if (entry) row.set(date, entry)
    else row.delete(date)
    reference.set(employeeId, row)
  }
  return {
    people: people.map(({ status, returnSubmissionId: _, jobTitle, ...person }): SheetPerson => ({
      ...person, jobTitle: jobTitle ?? undefined, key: "", status,
      // Where the whole case stands is said above the sheet; in it, only who is not part of the case stands out.
      source: status === "draft" ? "none" : caseId ? "case" : status === "submitted" ? "member" : status === "effective" ? "effective" : "none",
    })),
    rows,
    reference,
  }
}

const statuses: Record<string, SheetStatus> = { effective: "live", returned: "returned", rejected: "returned", submitted: "waiting",
  withdrawn: "taken", superseded: "taken", ready: "unsent", awaitingUnit: "unsent", draft: "unsent" }

/** Where a case or a unit's batch stands, as the sheet marks it. The days it changes are those of a roster in force, which stays
 * so until this one is approved; one replaced or rejected no longer tells which that is. */
export function reviewStatus(status: string | undefined, changes: number) {
  const found = status === undefined ? undefined : statuses[status]
  return { status: found, force: changes > 0 && found !== undefined && !["effective", "superseded", "rejected"].includes(status!) }
}

/** The line below it, for the approver. */
export function reviewDetail(status: string | undefined, people: Pick<SheetPerson, "status">[], waitingFor: string | undefined) {
  if (status === "effective") return liveDetail
  if (status === "submitted") return waitingFor ? `等${waitingFor}簽核` : "核准後才會生效"
  if (status === "rejected") return "不會生效"
  if (status === "superseded") return "以新版班表為準"
  if (status === "returned" || status === "withdrawn") return "調整後可重新送出"
  const planned = people.filter((person) => person.status !== "leave")
  return handedInText(planned.filter((person) => person.status === "submitted" || person.status === "effective").length, planned.length)
}

/** The shifts, 值班 and days off someone has in these rows, in the unit's order. */
export function usedShifts(rows: ReadonlyMap<number, SheetRow>, shifts: RosterShiftType[]) {
  const entries: RosterEntry[] = [...rows.values()].flatMap((row) => [...row.values()].filter((entry) => !entry.unit))
  const used = new Set(entries.map((entry) => rosterShiftFor(entry, shifts)?.id))
  const duties = new Set(entries.map((entry) => entry.duty?.code))
  return shifts.filter((shift) => shift.kind === "duty" ? duties.has(shift.code) : used.has(shift.id))
}
