import type { EmailItem, EmailItemKind } from "./email-notifications"

/** Made-up items, one of every kind of notification, to look at the LINE messages without a real request. */
export function lineSamples(): EmailItem[] {
  const item = (kind: EmailItemKind, name: string, details: object, extra: Partial<EmailItem> = {}): EmailItem => ({
    key: `sample:${name}`, kind, caseId: null, path: "/", applicant: "王小明", unit: "護理部", submittedAt: null, details: { ...details }, ...extra })
  const day = { kind: "work", code: "D", name: "白班", start: "2026-12-30T08:00:00+08:00", end: "2026-12-30T17:00:00+08:00" }
  const shifts = [{ date: "2026-12-30", day }]
  const leave = { type: "personal", startsAt: "2026-12-30T08:00:00+08:00", endsAt: "2026-12-30T12:00:00+08:00", minutes: 240, late: false, substitute: "李小華" }
  const cancel = { type: "maternity", byDay: true, startsAt: "2026-12-22T00:00:00+08:00", endsAt: "2027-01-15T00:00:00+08:00",
    beforeEndsAt: "2027-02-01T00:00:00+08:00", days: 17, minutes: 0, substitute: "李小華" }
  const swap = { date: "2026-12-30", targetDate: "2027-01-02", target: "李小華" }
  const overtime = { startsAt: "2026-12-28T17:00:00+08:00", endsAt: "2026-12-28T19:00:00+08:00", minutes: 120, compensation: "comp_leave",
    late: true, overDay: false, overMonth: false }
  const punch = { date: "2026-12-28", shift: { kind: "work", name: "白班", segments: [
    { start: "2026-12-28T08:00:00+08:00", end: "2026-12-28T17:00:00+08:00" }] }, inAt: null, outAt: "2026-12-28T17:05:00+08:00" }
  const progress = (of: string, state: string, details: object, extra: object = {}) =>
    item("progress", `${of}:${state}`, { of, state, step: null, next: null, details, ...extra })
  const send = (member: string) => item("roster_send", `send:${member}`, { unitId: 0, month: "2027-01", member }, { applicant: member })
  return [
    item("leave", "leave", leave), item("leave_cancel", "leave_cancel", cancel), item("shift_swap", "shift_swap", swap),
    item("punch_correction", "punch_correction", punch), item("overtime", "overtime", overtime),
    item("overtime_correction", "overtime_correction", { overtime, inAt: null, outAt: "2026-12-28T19:03:00+08:00" }),
    item("profile_change", "profile_change", { section: "contact" }),
    item("roster_approve", "roster_approve", { month: "2027-01", units: ["內科病房", "外科病房"] }, { applicant: "陳組長" }),
    item("leave_confirm", "leave_confirm", { shifts }), item("swap_confirm", "swap_confirm", swap),
    item("leave_cancel_confirm", "leave_cancel_confirm", { shifts }),
    send("王小明"), send("李小華"), send("陳大文"),
    progress("leave", "confirmed", leave, { next: "林主任" }), progress("overtime", "progress", overtime, { step: 1, next: "林主任" }),
    progress("leave", "approved", leave), progress("roster_member", "effective", { month: "2027-01", unitId: 0 }),
    progress("shift_swap", "returned", swap), progress("leave", "declined", leave),
  ]
}
