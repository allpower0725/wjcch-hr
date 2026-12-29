import { progressOfLabels, progressStatus, type ProgressOf, type ProgressState } from "./approval-progress"
import { shiftName, shiftTimes, type AttendanceShift } from "./attendance"
import { cancelPeriods } from "./leave-cancellation"
import { formatLeaveHours, leaveTypeLabels, longLeaveDates, longLeaveRangeLabel, type LeaveType } from "./leave-request"
import { compensationLabels, formatMinutes, type Compensation } from "./overtime"
import { profileSectionLabels, type ProfileSection } from "./profile-change"
import { askedEnds, askedOvertimeEnds, type CorrectionBreak } from "./punch-correction"
import { rosterDateLabel } from "./roster-calendar"
import { dayLabelText } from "./shift-swap"

export type EmailItemKind = "punch_correction" | "leave" | "shift_swap" | "profile_change" | "roster_approve" | "roster_send"
  | "leave_cancel" | "leave_confirm" | "swap_confirm" | "leave_cancel_confirm" | "overtime" | "overtime_correction" | "progress"

/** One thing waiting on the recipient, or the progress of what they sent, as hr.email_dispatch_begin gives it. */
export type EmailItem = {
  key: string
  kind: EmailItemKind
  caseId: string | null
  path: string
  applicant: string | null
  unit: string
  submittedAt: string | null
  details: Record<string, unknown>
}

export type EmailBatch = { messageId: string; to: string; name: string; items: EmailItem[] }
export type ComposedEmail = { subject: string; html: string; text: string }

/** The content id of the home page QR code the HTML shows. */
export const qrContentId = "home-qr"
/** The error code the sender gives when the Gmail variables are missing. */
export const missingConfigCode = "ECONFIG"

export const brand = "人資工作台"
const kindLabels: Record<Exclude<EmailItemKind, "progress">, string> = {
  punch_correction: "補打卡申請待您簽核",
  leave: "請假申請待您簽核",
  shift_swap: "調班申請待您簽核",
  leave_cancel: "銷假待您簽核",
  profile_change: "個人資料申請待您審核",
  roster_approve: "班表待您簽核",
  roster_send: "班表待您送出",
  leave_confirm: "代班待您確認",
  swap_confirm: "調班待您確認",
  leave_cancel_confirm: "銷假待您確認",
  overtime: "加班申請待您簽核",
  overtime_correction: "加班補打卡待您簽核",
}
/** The short name of each kind, as a card's label in the email and in 發信紀錄. */
export const emailCardLabels: Record<EmailItemKind, string> = {
  punch_correction: "補打卡", leave: "請假", shift_swap: "調班", leave_cancel: "銷假", profile_change: "個人資料",
  roster_approve: "班表簽核", roster_send: "班表送出", leave_confirm: "代班確認", swap_confirm: "調班確認",
  leave_cancel_confirm: "銷假確認", overtime: "加班", overtime_correction: "加班補打卡", progress: "簽核進度",
}
const sections: { title: string; kinds: EmailItemKind[] }[] = [
  { title: "待您簽核", kinds: ["punch_correction", "overtime_correction", "leave", "leave_cancel", "shift_swap", "overtime", "profile_change",
    "roster_approve"] },
  { title: "待您確認", kinds: ["leave_confirm", "swap_confirm", "leave_cancel_confirm"] },
  { title: "待您送出班表", kinds: ["roster_send"] },
  { title: "您的申請有新進度", kinds: ["progress"] },
]
export const colors = { primary: "#2b598b", action: "#386da7", soft: "#eaf3ff", text: "#1f2d3d", muted: "#5b6b7d", page: "#f4f7fb" }
const font = "'Noto Sans TC','Microsoft JhengHei','PingFang TC','Heiti TC',Arial,sans-serif"

/** One card of the email: a case, or one unit's rosters for a month however many members sent theirs. `who` is the
 * applicant and unit, or the unit and month of a roster; the title is the kind's label and who. */
export type EmailCard = { kind: EmailItemKind; path: string; who: string; title: string; facts: string[]; note: string | null; rows: CardRow[] }
/** A fact as a label and its value, for the LINE card's two columns. */
export type CardRow = { label: string; value: string }
/** The email writes a fact as label：value, or as `line` where it has its own wording; null where another fact's says it. */
type Fact = CardRow & { line?: string | null }
type Card = EmailCard

const linesOf = (facts: Fact[]) => facts.flatMap(({ label, value, line }) => line === null ? [] : [line ?? `${label}：${value}`])
const rowsOf = (facts: Fact[]): CardRow[] => facts.map(({ label, value }) => ({ label, value }))
const text = (value: unknown) => (typeof value === "string" ? value : "")
const hour = 60 * 60 * 1000
/** A moment in Taipei as YYYY-MM-DDTHH:MM. */
const taipeiStamp = (value: string) => new Date(Date.parse(value) + 8 * hour).toISOString().slice(0, 16)
const monthText = (month: string) => `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character]!)
}

function rangeText(startsAt: string, endsAt: string) {
  const [startDate, startTime] = taipeiStamp(startsAt).split("T")
  const [endDate, endTime] = taipeiStamp(endsAt).split("T")
  return startDate === endDate ? `${rosterDateLabel(startDate)}${startTime}–${endTime}`
    : `${rosterDateLabel(startDate)}${startTime} – ${rosterDateLabel(endDate)}${endTime}`
}

function longLeaveText(startsAt: string, endsAt: string) {
  const { first, last } = longLeaveDates({ startsAt, endsAt })
  return longLeaveRangeLabel(first, last)
}

/** Where a request the recipient sent stands. Why it came back stays on the page, so the email only points there. */
export type Progress = { of: ProgressOf; state: ProgressState; step: number | null; next: string | null; details: Record<string, unknown> }
export const progressOf = (item: EmailItem) => item.details as unknown as Progress

/** 加班申請, or 2027 年 1 月個人班表. */
export function progressName({ of, details }: Progress) {
  return of === "roster_member" || of === "roster_unit" ? `${monthText(text(details.month))}${progressOfLabels[of]}` : progressOfLabels[of]
}

function progressFacts(item: EmailItem): Fact[] {
  const { of, next, details } = progressOf(item)
  const facts = of === "roster_member" ? [] : factsOf({ ...item, kind: of === "roster_unit" ? "roster_approve" : of, applicant: of === "roster_unit" ? null : item.applicant, details })
  return [...facts, ...(next ? [{ label: "下一位", value: next }] : [])]
}

/** Who the item is about: the applicant, or the unit and month of a roster. */
function subjectOf(item: EmailItem) {
  if (item.kind === "roster_approve" || item.kind === "roster_send") return `${item.unit} ${monthText(text(item.details.month))}`
  return item.applicant ?? item.unit
}

/** Whether the request came back with a reason to read on its page. */
export const cameBack = (state: ProgressState) => state === "returned" || state === "rejected" || state === "declined"

function factsOf(item: EmailItem): Fact[] {
  const details = item.details
  switch (item.kind) {
    case "punch_correction": {
      const date = text(details.date)
      const shift = details.shift as AttendanceShift | null | undefined
      const facts = !date ? [] : [shift ? shiftFact(`${rosterDateLabel(date)}${shiftName(shift)} ${shiftTimes(shift, date).join("、")}`.trim())
        : { label: "日期", value: rosterDateLabel(date), line: rosterDateLabel(date) }]
      const asked = askedEnds({ shift: shift ?? { kind: "work" }, inAt: text(details.inAt) || null, outAt: text(details.outAt) || null,
        breaks: details.breaks as CorrectionBreak[] | undefined }, date)
      return [...facts, ...asked.map(({ label, at }) => {
        const name = label.includes(" ") ? `補 ${label}卡` : `補${label}`
        const value = taipeiStamp(at).slice(11)
        return { label: name, value, line: `${name} ${value}` }
      })]
    }
    case "overtime": {
      const limits = [...(details.overDay === true ? ["單日 12 小時"] : []), ...(details.overMonth === true ? ["每月 46 小時"] : [])]
      return [{ label: "時間", value: rangeText(text(details.startsAt), text(details.endsAt)) },
        { label: "時數", value: formatMinutes(Number(details.minutes) || 0) },
        { label: "換成", value: compensationLabels[details.compensation as Compensation] ?? "未填" },
        ...(details.late === true ? [{ label: "申請", value: "事後補申請", line: "此為事後補申請" }] : []),
        ...(limits.length ? [{ label: "超過上限", value: limits.join("、") }] : [])]
    }
    case "overtime_correction": {
      const overtime = (details.overtime ?? {}) as { startsAt?: unknown; endsAt?: unknown }
      const startsAt = text(overtime.startsAt)
      return [{ label: "加班", value: rangeText(startsAt, text(overtime.endsAt)) },
        ...askedOvertimeEnds({ inAt: text(details.inAt) || null, outAt: text(details.outAt) || null }, startsAt).map((line) => {
          const [label, ...value] = line.split(" ")
          return { label, value: value.join(" "), line }
        })]
    }
    case "leave": {
      const facts: Fact[] = [{ label: "假別", value: leaveTypeLabels[details.type as LeaveType] ?? "請假" },
        ...details.byDay === true ? [{ label: "長假", value: longLeaveText(text(details.startsAt), text(details.endsAt)) },
          { label: "天數", value: `共 ${Number(details.days)} 天` }]
          : [{ label: "時間", value: rangeText(text(details.startsAt), text(details.endsAt)) },
            { label: "時數", value: formatLeaveHours(Number(details.minutes) || 0) }]]
      if (text(details.substitute)) facts.push({ label: "代班人", value: text(details.substitute) })
      if (details.late === true) facts.push({ label: "申請", value: "補申請", line: "此為補申請" })
      return facts
    }
    case "leave_cancel": {
      const byDay = details.byDay === true
      const { before, after } = cancelPeriods({ byDay, startsAt: text(details.startsAt), endsAt: text(details.endsAt) || null,
        beforeEndsAt: text(details.beforeEndsAt) })
      const facts: Fact[] = [{ label: "假別", value: leaveTypeLabels[details.type as LeaveType] ?? "請假" }, { label: "原請假", value: before },
        { label: "銷假後", value: after }, byDay ? { label: "取消天數", value: `共 ${Number(details.days)} 天` }
          : { label: "取消時數", value: formatLeaveHours(Number(details.minutes) || 0) }]
      if (text(details.substitute)) facts.push({ label: "代班人", value: text(details.substitute) })
      return facts
    }
    case "shift_swap":
    case "swap_confirm": {
      // Without a colleague the shift moves to a day off of the applicant's own.
      const target = text(details.target)
      const [from, to] = [rosterDateLabel(text(details.date)), rosterDateLabel(text(details.targetDate))]
      return [{ label: target ? item.applicant || "申請人" : "原上班日", value: from,
        line: `${from}${item.applicant ?? ""} ${target ? "↔" : "→"} ${to}${target}` },
      { label: target || "改到", value: to, line: null }]
    }
    case "profile_change":
      return [{ label: "申請修改", value: profileSectionLabels[details.section as ProfileSection] ?? "個人資料" }]
    case "roster_approve": {
      const units = Array.isArray(details.units) ? details.units.filter((unit) => typeof unit === "string") : []
      const facts = [{ label: "送審單位", value: units.length ? units.join("、") : item.unit }]
      if (item.applicant) facts.push({ label: "送出人", value: item.applicant })
      return facts
    }
    case "roster_send":
      return []
    case "progress":
      return progressFacts(item)
    case "leave_confirm":
    case "leave_cancel_confirm": {
      const shifts = Array.isArray(details.shifts) ? details.shifts as { date?: unknown; day?: unknown }[] : []
      return shifts.map((shift) => {
        const date = text(shift.date)
        const day = shift.day as Parameters<typeof dayLabelText>[0] | null | undefined
        return shiftFact(day ? `${rosterDateLabel(date)}${dayLabelText(day, date)}` : rosterDateLabel(date))
      })
    }
  }
}

/** 12/30（三）白班 08:00–17:00, whose times go below the shift in the narrow LINE card. */
const shiftFact = (line: string): Fact => ({ label: "班次", value: line.replace(/ (?=\d\d:\d\d)/, "\n"), line })

function noteOf(item: EmailItem) {
  if (item.kind === "leave_confirm") return `${item.applicant ?? "同仁"}請您代以下班次，請確認是否同意。`
  if (item.kind === "leave_cancel_confirm") return `${item.applicant ?? "同仁"}要銷假，不需要您代以下班次，請確認是否同意。`
  if (item.kind === "swap_confirm") return `${item.applicant ?? "同仁"}想和您調班，請確認是否同意。`
  return null
}

/** The email's cards for these items, in order: 發信紀錄 lists a message's items the same way. */
export function emailCards(items: EmailItem[]): EmailCard[] {
  const cards: Card[] = []
  const rosters = new Map<string, { card: Card; members: string[] }>()
  for (const item of items) {
    if (item.kind === "roster_send") {
      const group = `${String(item.details.unitId)}|${text(item.details.month)}`
      const member = text(item.details.member) || item.applicant || ""
      const known = rosters.get(group)
      if (known) {
        known.members.push(member)
      } else {
        const who = subjectOf(item)
        const card: Card = { kind: item.kind, path: item.path, who, title: `${emailCardLabels[item.kind]} · ${who}`, facts: [], note: null, rows: [] }
        rosters.set(group, { card, members: [member] })
        cards.push(card)
      }
      continue
    }
    if (item.kind === "progress") {
      const progress = progressOf(item)
      const who = `${progressName(progress)}：${progressStatus(progress).label}`
      const facts = factsOf(item)
      cards.push({ kind: item.kind, path: item.path, who, title: who, note: null, rows: rowsOf(facts),
        facts: [...linesOf(facts), ...(cameBack(progress.state) ? ["原因請開啟這件查看。"] : [])] })
      continue
    }
    const who = item.kind === "roster_approve" ? subjectOf(item) : `${item.applicant ?? ""}（${item.unit}）`
    const facts = factsOf(item)
    cards.push({ kind: item.kind, path: item.path, who, title: `${emailCardLabels[item.kind]} · ${who}`, facts: linesOf(facts), note: noteOf(item), rows: rowsOf(facts) })
  }
  for (const { card, members } of rosters.values()) {
    card.facts = [`已送出個人班表：${members.join("、")}`]
    card.rows = [{ label: "已送出", value: members.join("、") }]
  }
  return cards
}

/** The message in one line: the email's subject after the brand, and what LINE shows as the phone's notification. */
export function headlineFor(items: EmailItem[], cards: Card[]) {
  const [{ kind }] = items
  if (cards.length === 1) {
    if (kind !== "progress") return `${kindLabels[kind]}：${subjectOf(items[0])}`
    const progress = progressOf(items[0])
    return `您的${progressName(progress).replace(/^\d/, " $&")}${progressStatus(progress).label}`
  }
  const news = cards.filter((card) => card.kind === "progress").length
  if (news === cards.length) return `您有 ${news} 件申請有新進度`
  return `有 ${cards.length - news} 件事項待您處理${news ? `、${news} 件申請有新進度` : ""}`
}

function leadFor(cards: Card[], checked: string) {
  const news = cards.filter((card) => card.kind === "progress").length
  const what = !news ? "以下事項等待您處理" : news === cards.length ? "您送出的申請有新進度" : "以下事項等待您處理，另有您送出的申請的新進度"
  return `${what}（台北時間 ${checked}）`
}

function cardHtml(card: Card, origin: string) {
  const href = escapeHtml(`${origin}${card.path}`)
  const note = card.note ? `<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:${colors.text};">${escapeHtml(card.note)}</p>` : ""
  const facts = card.facts.map((fact) =>
    `<p style="margin:0 0 4px;font-size:15px;line-height:1.6;color:${colors.text};">${escapeHtml(fact)}</p>`).join("")
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:${colors.soft};border-left:4px solid ${colors.action};border-radius:8px;">
<tr><td style="padding:14px 16px;">
<p style="margin:0 0 8px;font-size:16px;line-height:1.5;font-weight:700;color:${colors.primary};">${escapeHtml(card.title)}</p>
${note}${facts}
<p style="margin:12px 0 0;"><a href="${href}" aria-label="開啟這件：${escapeHtml(card.title)}" style="display:inline-block;padding:12px 20px;background:${colors.action};color:#ffffff;font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;border-radius:8px;">開啟這件</a></p>
</td></tr></table>`
}

function groupsOf(cards: Card[]) {
  return sections.map((section) => ({ title: section.title, cards: cards.filter((card) => section.kinds.includes(card.kind)) }))
    .filter((group) => group.cards.length > 0)
}

/** The email for one person: every item waiting on them and the progress of what they sent, grouped, with a link to each and the home page QR code. */
export function composeEmail(batch: EmailBatch, origin: string, now: Date): ComposedEmail {
  const cards = emailCards(batch.items)
  const subject = `【${brand}】${headlineFor(batch.items, cards)}`
  const time = new Date(now.getTime() + 8 * hour).toISOString()
  const checked = `${time.slice(0, 10).replaceAll("-", "/")} ${time.slice(11, 16)}`
  const greeting = `${batch.name} 您好：`
  const lead = leadFor(cards, checked)
  const home = `${origin}/`
  const footer = ["此信由系統自動寄出，請勿直接回覆。", "電子郵件有誤請至「個人資料」修改。"]
  const groups = groupsOf(cards)

  const html = `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${colors.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${colors.page};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;font-family:${font};color:${colors.text};">
<tr><td style="padding:18px 24px;background:${colors.primary};border-radius:12px 12px 0 0;">
<p style="margin:0;font-size:18px;line-height:1.4;font-weight:700;color:#ffffff;">WJCCH ${brand}</p>
</td></tr>
<tr><td style="padding:24px 24px 8px;">
<p style="margin:0 0 8px;font-size:16px;line-height:1.6;">${escapeHtml(greeting)}</p>
<p style="margin:0;font-size:15px;line-height:1.6;color:${colors.muted};">${escapeHtml(lead)}</p>
</td></tr>
${groups.map((group) => `<tr><td style="padding:16px 24px 4px;">
<h2 style="margin:0 0 12px;font-size:17px;line-height:1.4;color:${colors.primary};">${escapeHtml(group.title)}</h2>
${group.cards.map((card) => cardHtml(card, origin)).join("\n")}
</td></tr>`).join("\n")}
<tr><td style="padding:16px 24px 24px;border-top:1px solid ${colors.soft};text-align:center;">
<p style="margin:0 0 12px;font-size:15px;line-height:1.6;"><a href="${escapeHtml(home)}" style="color:${colors.action};font-weight:700;">人資工作台首頁</a></p>
<img src="cid:${qrContentId}" width="160" height="160" alt="開啟人資工作台首頁的 QR Code" style="display:block;margin:0 auto 8px;width:160px;height:160px;border:0;">
<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:${colors.muted};">用手機掃描開啟人資工作台</p>
${footer.map((line) => `<p style="margin:0;font-size:13px;line-height:1.6;color:${colors.muted};">${escapeHtml(line)}</p>`).join("\n")}
</td></tr>
</table>
</td></tr></table>
</body></html>`

  const textBody = [greeting, lead, "",
    ...groups.flatMap((group) => [`■ ${group.title}`, ...group.cards.flatMap((card) => [
      `・${card.title}`, ...(card.note ? [`  ${card.note}`] : []), ...card.facts.map((fact) => `  ${fact}`),
      `  開啟這件：${origin}${card.path}`, ""])]),
    `人資工作台首頁：${home}`, "用手機掃描開啟人資工作台（見 HTML 信件中的 QR Code）", "", ...footer].join("\n")

  return { subject, html, text: textBody }
}

const reasons = {
  auth: "Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD",
  address: "收件地址無效",
  limit: "已達 Gmail 每日寄信上限",
  connection: "無法連線到 Gmail",
  config: "尚未設定 GMAIL_USER 或 GMAIL_APP_PASSWORD",
  other: "寄送失敗",
}

/** Why a send failed, in Chinese with the error's code; never the error's own message, which may quote a credential. */
export function failureReason(error: unknown): string {
  const fields = error !== null && typeof error === "object" ? error as Record<string, unknown> : {}
  const code = typeof fields.code === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(fields.code) ? fields.code : null
  const responseCode = typeof fields.responseCode === "number" && Number.isInteger(fields.responseCode) ? fields.responseCode : null
  const response = typeof fields.response === "string" ? fields.response : ""
  const command = typeof fields.command === "string" ? fields.command : ""
  const reason = code === missingConfigCode ? reasons.config
    : code === "EAUTH" ? reasons.auth
    : /5\.4\.5|Daily user sending limit/i.test(response) ? reasons.limit
    : code === "EENVELOPE" || ((responseCode === 550 || responseCode === 553)
      && (/RCPT/i.test(command) || /recipient|address|account/i.test(response))) ? reasons.address
    : code === "ETIMEDOUT" || code === "ECONNECTION" || code === "ESOCKET" ? reasons.connection
    : reasons.other
  const marks = [code, responseCode].filter((mark) => mark !== null)
  return (marks.length ? `${reason}（${marks.join(" ")}）` : reason).slice(0, 500)
}
