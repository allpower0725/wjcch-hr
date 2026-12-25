"use client"

import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { DateInput } from "@ui-sdk/react/date-input"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Textarea } from "@ui-sdk/react/textarea"
import { ArrowLeftRight, CalendarMinus, CalendarPlus, CalendarRange, CalendarX2, Check, ChevronDown, CircleAlert, ClipboardList, Clock3, Eye, FilePen,
  LoaderCircle, Send, Undo2, X } from "lucide-react"
import { dayLabel } from "../lib/attendance"
import {
  annualHint, annualProblem, compHint, compNotes, compProblem, countedLeave, coverStatusLabels, coverStatusTones, formatLeaveDuration, formatLeaveHours, isLateLeave, leavePeriodLabel, leaveProblems, leaveRangeLabel,
  leaveShiftLabel, leaveStamp, leaveStatusLabels, leaveStatusTones, leaveTextLimit, leaveTypeLabels, leaveTypes, longLeaveDates,
  longLeaveProblems, longLeaveRangeLabel, taipeiStamp, trimLeaveText, type AnnualLeaveBalance, type CompLeaveBalance,
  type LeaveApplication, type LeaveCancellation, type LeaveCase, type LeaveCover, type LeaveFailure, type LeaveForm, type LeavePost, type LeaveQuote,
  type LeaveRequestBody, type LeaveRoute, type LeaveShift, type LeaveSubstitute, type LeaveType, type MyLeaves,
} from "../lib/leave-request"
import type { LeaveUnitCalendar } from "../lib/leave-calendar-db"
import { offsetDate } from "../lib/roster-calendar"
import {
  chosenCovers, initialLeaveValues, leaveDayLabel, leaveEndChoices, leaveStartChoices, noStartDayText,
  type LeaveDay, type TimeChoice,
} from "../lib/leave-times"
import { returnedLeaves, returnedLeaveText, type LeaveAttention, type ReturnedLeave } from "../lib/attention-items"
import { applicationPeriod, cancelPeriods } from "../lib/leave-cancellation"
import { applicationTitle, confirmationSummary, waitingText, withConfirmSteps, type SwapCase, type SwapPerson } from "../lib/shift-swap"
import { useRosterIdentity } from "./admin-identity-controls"
import { AttentionItem, AttentionList } from "./attention-items"
import { EmptyDayArt } from "./calendar-art"
import { LeaveCalendar } from "./leave-calendar"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { DropAction, OnlyDrop } from "./drop-request"
import { ConfirmHead, NextStep, ResultView, type Message } from "./message"
import { RoutePreview } from "./punch-corrections"
import {
  ConfirmationItem, leaveUnavailable as unavailable, postLeave, RosterChanges, SwapDecision, SwapForm, swapMove, type SwapPrevious,
} from "./shift-swaps"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./leave-requests.module.css"

gsap.registerPlugin(useGSAP)

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const typeItems = leaveTypes.map((item) => ({ value: item.key, label: item.label }))
const longTypeItems = typeItems.filter((item) => !countedLeave(item.value))

let lastShown: { month: string; from?: string; at: number } | undefined

/** 1 or -1 when the month was just turned forward or back, so the list slides in from that side; 0 on first load. */
function slideDirection(month: string) {
  const now = performance.now()
  if (lastShown?.month !== month) lastShown = { month, from: lastShown?.month, at: now }
  const { from, at } = lastShown
  if (!from || now - at > 1500) return 0
  return month > from ? 1 : -1
}

/** 8 or 3.5: minutes as a number of hours. */
const hours = (minutes: number) => Number((minutes / 60).toFixed(2))

/** A form stamp (Taipei YYYY-MM-DDTHH:MM) as a moment. */
const stampMoment = (stamp: string) => `${stamp}:00+08:00`

/**
 * One month of 請假/調班 for the signed-in employee or the person an administrator switched to: 特休 and the month's leave
 * in one row with the way to ask for leave or a 調班, 待處理事項 (what colleagues ask this employee to agree to and their
 * returned requests, whatever the month), the unit's calendar and the requests in the month.
 */
export function LeaveRequests({ data, route, unit, attention }: {
  data: MyLeaves
  route: LeaveRoute | LeaveFailure
  unit?: LeaveUnitCalendar
  attention: LeaveAttention[]
}) {
  const { month, today, firstMonth, lastMonth, annual, comp, monthMinutes, applications, confirmations, workDays, leaveDays, prefill } = data
  const router = useRouter()
  const root = useRef<HTMLDivElement>(null)
  const lists = useRef<HTMLDivElement>(null)
  const [refreshing, startRefresh] = useTransition()
  const [notice, setNotice] = useState("")
  const [date, setDate] = useState(() => prefill?.date.startsWith(month + "-") ? prefill.date
    : today.startsWith(month + "-") ? today : `${month}-01`)
  const opened = Boolean(prefill && "start" in prefill)

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(lists.current, { xPercent: 6 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [month] })

  const notes = compNotes(comp)
  const done = (text: string) => {
    setNotice(text)
    startRefresh(() => router.refresh())
  }

  return (
    <div ref={root} className={look.layout}>
      <LoadingFeedback message={refreshing ? "正在更新請假紀錄…" : undefined} />
      <div className={styles.status} role="status">{notice && <Notice tone="done" text={notice} />}</div>
      <AttentionList>
        {[
          ...confirmations.map((item) => <ConfirmationItem key={item.caseId} item={item} onDone={done} />),
          ...returnedLeaves(attention).map((item) => <ReturnedItem key={item.caseId} item={item} />),
        ]}
      </AttentionList>
      <section className={`${panel.panel} ${styles.summary}`} aria-label="請假摘要">
        <dl className={look.stats}>
          <div data-stat><dt>特休餘額</dt><dd>{annual.set && annual.balanceMinutes !== null
            ? <><span className={look.big}>{hours(annual.balanceMinutes)}</span> 小時</> : <span className={styles.unset}>未設定</span>}</dd></div>
          <div data-stat><dt>補休餘額</dt><dd className={styles.duration}><Duration minutes={comp.balanceMinutes} /></dd></div>
          <div data-stat><dt>{Number(month.slice(5))} 月請假</dt><dd><span className={look.big}>{hours(monthMinutes)}</span> 小時</dd></div>
        </dl>
        <div className={styles.apply} data-stat>
          <LeaveDialog annual={annual} comp={comp} today={today} workDays={workDays} leaveDays={leaveDays} month={month} route={route}
            rostered={unit && unit.days.some((day) => day.employeeId === unit.viewerId)}
            date={opened ? prefill?.date : date} initiallyOpen={opened} onDone={() => startRefresh(() => router.refresh())} />
        </div>
        {notes.length > 0 && <ul className={styles.balanceNotes}>{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
      </section>

      {prefill && "problem" in prefill && <Notice tone="info" text={dayLabel(prefill.date)} more={prefill.problem} />}

      <div ref={lists} className={look.lists}>
        <LeaveCalendar month={month} today={today} firstMonth={firstMonth} lastMonth={lastMonth} unit={unit} date={date}
          onDate={setDate} />
        <section className={`${panel.panel} ${look.section}`} aria-labelledby="leave-applications">
          <div className={look.heading}>
            <h2 id="leave-applications" className={look.title}>我的申請</h2>
            <span className={panel.count}>{applications.length} 件</span>
          </div>
          {applications.length === 0 ? <Empty text="這個月還沒有請假或調班申請。" />
            : <ul className={look.items}>{applications.map((item) => <ApplicationItem key={item.caseId} item={item} />)}</ul>}
        </section>
      </div>
    </div>
  )
}

/** 34 小時 30 分 with the numbers large. */
function Duration({ minutes }: { minutes: number }) {
  return formatLeaveDuration(minutes).split(" ").map((part, index) =>
    index % 2 ? ` ${part} ` : <span key={index} className={look.big}>{part}</span>)
}

const applicationIcons = { leave: ClipboardList, swap: ArrowLeftRight, cancel: CalendarX2 }

/** A returned leave, 調班 or 銷假 that can still be sent again, opened where it can be changed. */
function ReturnedItem({ item }: { item: ReturnedLeave }) {
  const { title, period } = returnedLeaveText(item)
  return (
    <AttentionItem icon={applicationIcons[item.kind]} title={title} badges={[{ label: item.declined ? "對方不同意" : "已退回", tone: "issue" }]}
      meta={period || undefined} reason={item.reason} reasonLabel={item.declined ? "不同意的原因" : undefined}
      action={
        <Button className={buttons.basic} data-tone="primary" aria-label={`修改後重新送出，${title}`}
          render={<PortalLink href={`/leave?case=${item.caseId}`} />}>
          <FilePen size={18} aria-hidden="true" /><span>修改後重新送出</span>
        </Button>
      } />
  )
}

function ApplicationItem({ item }: { item: LeaveApplication }) {
  const swap = item.kind === "swap"
  const cancel = item.kind === "cancel"
  const range = applicationPeriod(item)
  const title = applicationTitle(item)
  const Icon = applicationIcons[item.kind]
  const waiting = item.status === "submitted" ? waitingText(item.assignee, item.confirming) : ""
  const declined = item.declined && item.status !== "dropped"
  return (
    <li className={look.item} data-tone={declined ? "issue" : undefined}>
      <span className={look.itemIcon}><Icon size={20} aria-hidden="true" /></span>
      <div className={look.itemBody}>
        <h3 className={look.itemTitle}>{title}</h3>
        <ul className={look.badges}>
          {declined ? <li className={look.badge} data-tone="issue">對方不同意</li>
            : <li className={look.badge} data-tone={leaveStatusTones[item.status]}>{leaveStatusLabels[item.status]}</li>}
          {!swap && item.byDay && <li className={look.badge} data-tone="neutral">長假</li>}
          {item.kind === "leave" && item.late && <li className={look.badge} data-tone="neutral">補申請</li>}
        </ul>
        {range && <p className={look.itemMeta}>{range}</p>}
        <p className={look.itemMeta}>送出 <time dateTime={item.submittedAt}>{timestamp.format(new Date(item.submittedAt))}</time>
          {waiting && ` · ${waiting}`}</p>
        {item.blockReason && item.status === "submitted" && <p className={look.warning}>{item.blockReason}</p>}
      </div>
      <div className={look.itemAction}>
        <Button className={buttons.basic} data-tone="neutral" aria-label={swap || cancel ? `查看${title}` : `查看${range}的請假申請`}
          render={<PortalLink href={`/leave?case=${item.caseId}`} />}>
          <Eye size={18} aria-hidden="true" /><span>查看</span>
        </Button>
      </div>
    </li>
  )
}

function Empty({ text }: { text: string }) {
  return <div className={look.empty}><EmptyDayArt className={look.emptyArt} /><p>{text}</p></div>
}

type Previous = {
  caseId: string
  type: LeaveType
  byDay: boolean
  startsAt: string
  endsAt: string
  reason: string | null
  lateReason: string | null
  substitutes: LeaveCover[]
}
type Kind = "leave" | "swap"

const kinds = [
  { value: "leave", label: "請假", Icon: CalendarMinus },
  { value: "swap", label: "調班", Icon: ArrowLeftRight },
] as const
const descriptions: Record<Kind, string> = {
  leave: "只計算班表上的上班時段，兩頭班的休息與休假日不算。",
  swap: "交換整班，對方同意並經主管核准後生效，不扣假。",
}
const ownDayDescription = "把班改到自己的休假日，經主管核准後生效，不扣假。"
const longDescription = "以整天計算，中間的休假日也算，可以請到還沒排班的月份。"
const modes = [
  { value: "shift", label: "依班次", Icon: Clock3 },
  { value: "day", label: "長假", Icon: CalendarRange },
] as const
const nouns: Record<Kind, string> = { leave: "請假申請", swap: "調班申請" }
const withdrawals: Record<Kind | "cancel", { noun: string; text: ReactNode; done: ReactNode }> = {
  leave: {
    noun: nouns.leave, text: <>取回後<strong>不再簽核</strong>，這段時間可以重新申請。</>,
    done: <>這段時間可以<strong>修改後重新申請</strong></>,
  },
  swap: {
    noun: nouns.swap, text: <>取回後<strong>不再處理</strong>，可以重新申請。</>,
    done: <><strong>班表維持原樣</strong>，可以修改後重新申請</>,
  },
  cancel: {
    noun: "銷假申請", text: <>取回後<strong>不再處理</strong>，原請假照常有效。</>,
    done: <><strong>原請假照常有效</strong>，可以重新申請銷假</>,
  },
}

/**
 * The application dialog, opened from 新增申請 with 請假 and 調班 to choose from, or 修改後重新送出 when previous is a
 * returned case, which keeps its kind.
 */
export function LeaveDialog({ annual, comp, today, workDays, leaveDays, month, rostered, route, date, initiallyOpen, previous, onDone }: {
  annual: AnnualLeaveBalance
  comp: CompLeaveBalance
  today: string
  workDays: MyLeaves["workDays"]
  /** The days a leave can start or end on; missing while the database does not list them yet. */
  leaveDays?: LeaveDay[]
  /** The month a leave starts in. */
  month: string
  /** Whether the employee is on a roster in force for the month; missing when not known. */
  rostered?: boolean
  route: LeaveRoute | LeaveFailure
  /** The day chosen on the calendar or by 打卡紀錄: a leave opens on its whole shift, a 調班 starts from it. */
  date?: string
  initiallyOpen?: boolean
  previous?: ({ kind: "leave" } & Previous) | ({ kind: "swap" } & SwapPrevious)
  onDone(caseId: string): void
}) {
  const [open, setOpen] = useState(Boolean(initiallyOpen))
  const [kind, setKind] = useState<Kind>(previous?.kind ?? "leave")
  const wasLong = previous?.kind === "leave" && previous.byDay
  const [byDay, setByDay] = useState(wasLong)
  const [ownDay, setOwnDay] = useState(false)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ caseId: string; message: Message }>()
  const [formKey, setFormKey] = useState(0)
  const Icon = previous ? FilePen : CalendarPlus
  const onSent = (caseId: string, message: Message) => setSent({ caseId, message })

  function close() {
    setOpen(false)
    setFormKey((key) => key + 1)
    setKind(previous?.kind ?? "leave")
    setByDay(wasLong)
    if (sent) {
      setSent(undefined)
      onDone(sent.caseId)
    }
  }

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) setOpen(true)
      else close()
    }}>
      <LoadingFeedback message={sending ? `正在送出${nouns[kind]}…` : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="primary">
        <Icon size={18} aria-hidden="true" /><span>{previous ? "修改後重新送出" : "新增申請"}</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${look.dialog}`}>
        <div className={`${draft.dialogStack} ${styles.applicationStack}`}>
          {sent ? <ResultView message={sent.message} /> : <>
            <DialogTitle className={draft.dialogTitle}>{previous ? "修改後重新送出" : "新增申請"}</DialogTitle>
            <DialogDescription className={draft.description}>{
              kind === "leave" && byDay ? longDescription : kind === "swap" && ownDay ? ownDayDescription : descriptions[kind]}</DialogDescription>
            <div className={styles.kindBody}>
              {!previous && <RadioGroup className={shared.radioGroup} aria-label="申請類型" value={kind} disabled={sending}
                onValueChange={(next) => {
                  if (next === "leave" || next === "swap") setKind(next)
                }}>
                {kinds.map(({ value, label, Icon: KindIcon }) => <label className={shared.radioOption} key={value}>
                  <Radio value={value} aria-label={label}><RadioIndicator /></Radio>
                  <KindIcon size={18} aria-hidden="true" /><span>{label}</span>
                </label>)}
              </RadioGroup>}
              {/* Both forms stay mounted so switching back keeps what was entered. */}
              {previous?.kind !== "swap" && <div className={styles.kindForm} hidden={kind !== "leave"}>
                <LeaveForm key={`${formKey}-${date ?? ""}`} annual={annual} comp={comp} today={today} route={route} leaveDays={leaveDays}
                  month={month} rostered={rostered} date={date} byDay={byDay} setByDay={setByDay}
                  previous={previous?.kind === "leave" ? previous : undefined} sending={sending} setSending={setSending} onSent={onSent} />
              </div>}
              {previous?.kind !== "leave" && <div className={styles.kindForm} hidden={kind !== "swap"}>
                <SwapForm key={`${formKey}-${date ?? ""}`} today={today} workDays={workDays} route={route}
                  prefillDate={date && date >= today ? date : undefined} onOwnDay={setOwnDay}
                  previous={previous?.kind === "swap" ? previous : undefined} sending={sending} setSending={setSending} onSent={onSent} />
              </div>}
            </div>
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

type Values = {
  type: LeaveType | null
  startDate: string | null
  start: string | null
  endDate: string | null
  end: string | null
  /** The first and the last day of 長假. */
  firstDay: string | null
  lastDay: string | null
  reason: string
  lateReason: string
}
type Touchable = "type" | "start" | "end" | "reason" | "lateReason"
/** The latest quote of a period; an error keeps the period's last good quote, so its shifts and choices stay shown. */
type Quoted = { key: string; span: string; quote?: LeaveQuote; error?: string }
/** The 代班人 picked for each shift, by the shift's date. */
type Picks = Record<string, number>

const picksOf = (covers: LeaveCover[] = []): Picks => Object.fromEntries(covers.map((cover) => [cover.date, cover.employeeId]))
const picksKey = (picks: Picks) => Object.entries(picks).sort(([a], [b]) => a.localeCompare(b)).join(";")

/** The colleagues asked to cover, each once, in the order of the first shift they cover, as the quote offers them. */
function coverPeople(chosen: LeaveCover[], shifts: LeaveShift[]) {
  const people: SwapPerson[] = []
  for (const cover of chosen) {
    if (people.some((person) => person.employeeId === cover.employeeId)) continue
    const person = shifts.find((shift) => shift.date === cover.date)?.candidates?.find((entry) => entry.employeeId === cover.employeeId)
    if (person) people.push(person)
  }
  return people
}

function initialValues(startDays: LeaveDay[], allDays: LeaveDay[], date?: string, previous?: Previous): Values {
  const days = previous?.byDay ? longLeaveDates(previous) : undefined
  return {
    type: previous?.type ?? null,
    ...initialLeaveValues(startDays, allDays, days ? {} : previous ? { previous } : { date }),
    firstDay: days?.first ?? null, lastDay: days?.last ?? null,
    reason: previous?.reason ?? "", lateReason: previous?.lateReason ?? "",
  }
}

/** Why the period cannot be sent, from the hours the database worked out for it. */
function periodProblem(quote: LeaveQuote) {
  if (quote.missingDates.length) return `${quote.missingDates.map(dayLabel).join("、")}還沒有已生效的班表，不能請假。`
  if (quote.minutes === 0) return "這段時間沒有需要請假的上班時段。"
  if (quote.minutes < 30) return "請假時數至少 0.5 小時。"
  return undefined
}

function LeaveForm({ annual, comp, today, route, leaveDays, month, rostered, date, byDay, setByDay, previous, sending, setSending, onSent }: {
  annual: AnnualLeaveBalance
  comp: CompLeaveBalance
  today: string
  route: LeaveRoute | LeaveFailure
  leaveDays?: LeaveDay[]
  month: string
  rostered?: boolean
  date?: string
  /** Asking for 長假, by day; a leave sent again keeps the way it was asked for. */
  byDay: boolean
  setByDay(value: boolean): void
  previous?: Previous
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, message: Message): void
}) {
  const identity = useRosterIdentity()
  const id = useId()
  const allDays = leaveDays ?? []
  // One sent again can go back to the day it started.
  const since = previous && taipeiStamp(previous.startsAt).slice(0, 10)
  // A leave starts on a work day of the month and may end on any later work day.
  const startDays = allDays.filter((day) => day.date.startsWith(month + "-"))
  const [initial] = useState(() => initialValues(startDays, allDays, date, previous))
  const [values, setValues] = useState(initial)
  const [touched, setTouched] = useState<Partial<Record<Touchable, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const [quoted, setQuoted] = useState<Quoted>()
  const [initialPicks] = useState(() => picksOf(previous?.substitutes))
  const [picked, setPicked] = useState(initialPicks)
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)

  const form: LeaveForm = {
    type: values.type ?? "", startsAt: values.start ?? "", endsAt: values.end ?? "",
    reason: values.reason, lateReason: values.lateReason,
  }
  const now = new Date()
  const dayProblems = longLeaveProblems({ type: form.type, firstDate: values.firstDay ?? "", lastDate: values.lastDay ?? "",
    reason: values.reason, lateReason: values.lateReason }, today, since)
  const span = byDay ? `day|${values.firstDay}|${values.lastDay}` : `${form.startsAt}|${form.endsAt}`
  const quotable = byDay ? !dayProblems.startsAt && !dayProblems.endsAt
    : leaveStamp(form.startsAt) && leaveStamp(form.endsAt) && form.endsAt > form.startsAt
  // The hours, shifts and the colleagues who could cover each depend on the period only, so they stay shown while the
  // 代班人 chosen are checked.
  const spanned = quotable && quoted?.span === span ? quoted : undefined
  const quote = spanned?.quote
  const chosen = quote ? chosenCovers(quote.shifts, picked, today) : []
  const people = quote ? coverPeople(chosen, quote.shifts) : []
  const key = `${span}|${chosen.map((cover) => `${cover.date}=${cover.employeeId}`).join(",")}`
  const current = spanned && quoted?.key === key ? quoted : undefined
  const covered = chosen.length ? current?.quote?.substitutes ?? undefined : undefined
  const coverProblems = new Map((covered?.problems ?? []).map((item) => [item.date, item.problem]))
  const startDay = allDays.find((day) => day.date === values.startDate)
  const endDay = allDays.find((day) => day.date === values.endDate)
  const startChoices = startDay ? leaveStartChoices(startDay) : []
  const endChoices = endDay ? leaveEndChoices(endDay, values.start ?? undefined) : []
  // Later days whose shift still has a time after the start.
  const endDays = values.start ? allDays.filter((day) => day.date >= (values.startDate ?? "")
    && leaveEndChoices(day, values.start ?? undefined).length) : []
  // A start or end off the half hour is fine when it is the start or end of a shift, as the choices offer it.
  const allowed = [...startChoices, ...endChoices].map((item) => item.stamp)
  const problems = byDay ? dayProblems : leaveProblems(form, now, today, allowed, since)
  if (!problems.type) {
    const minutes = quote?.minutes ?? 0
    const balanceIssue = values.type === "annual" ? annualProblem(annual, minutes)
      : values.type === "compensatory" ? compProblem(comp, minutes) : undefined
    if (balanceIssue) problems.type = balanceIssue
  }
  const balanceHint = values.type === "annual" ? annualHint(annual) : values.type === "compensatory" ? compHint(comp) : ""
  // 長假 may cover no shift yet.
  const period = quote && !byDay ? periodProblem(quote) : undefined
  const late = byDay ? values.firstDay !== null && values.firstDay < today : leaveStamp(form.startsAt) && isLateLeave(form.startsAt, now)
  const touchedKey = { type: "type", startsAt: "start", endsAt: "end", reason: "reason", lateReason: "lateReason" } as const
  const shown = (field: keyof typeof touchedKey) => (attempted || touched[touchedKey[field]]) ? problems[field] : undefined
  const dirty = JSON.stringify(values) !== JSON.stringify(initial) || picksKey(picked) !== picksKey(initialPicks)
  const covers = JSON.stringify(chosen)

  // The shifts and hours of the period, worked out by the database once typing stops.
  useEffect(() => {
    if (!quotable) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const substitutes = JSON.parse(covers) as LeaveCover[]
        const result = await postLeave<LeaveQuote>({
          action: "leaveQuote", ...(byDay ? { byDay, firstDate: values.firstDay ?? "", lastDate: values.lastDay ?? "" }
            : { startsAt: form.startsAt, endsAt: form.endsAt }), ...(substitutes.length > 0 && { substitutes }),
        }, identity, controller.signal)
        setQuoted((before) => "error" in result
          ? { key, span, error: result.error, quote: before?.span === span ? before.quote : undefined }
          : { key, span, quote: result })
      } catch {
        // A newer period replaced this one.
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, span, quotable, identity, byDay, values.firstDay, values.lastDay, form.startsAt, form.endsAt, covers])

  function pick(date: string, employeeId: number | null) {
    setPicked((now) => {
      const { [date]: _left, ...rest } = now
      return employeeId === null ? rest : { ...rest, [date]: employeeId }
    })
    setError("")
  }

  function change(next: Partial<Values>, touch?: Touchable) {
    setValues((now) => ({ ...now, ...next }))
    if (touch) setTouched((now) => ({ ...now, [touch]: true }))
    setError("")
  }

  // Both ways keep the type and the reasons; 長假 opens on the day already chosen and drops 特休 or 補休, which it cannot be.
  function changeMode(next: string | null) {
    const long = next === "day"
    if (long === byDay) return
    setByDay(long)
    const start = values.startDate ?? date
    if (long) change({ ...(countedLeave(values.type) && { type: null }),
      ...(!values.firstDay && start && start >= offsetDate(today, -7) && { firstDay: start }) })
    else setError("")
    setAttempted(false)
    setTouched((now) => ({ reason: now.reason, lateReason: now.lateReason }))
  }

  const dayOf = (value: string | null) => allDays.find((day) => day.date === value)

  // A new start day takes its whole shift; a later end, the end of that day's shift.
  function chooseStartDay(value: string | null) {
    const day = dayOf(value)
    if (!day) return
    change({ startDate: day.date, start: leaveStartChoices(day)[0]?.stamp ?? null, endDate: day.date,
      end: leaveEndChoices(day).at(-1)?.stamp ?? null }, "start")
  }

  function chooseStart(value: string | null) {
    if (!value) return
    const keep = values.end && values.end > value
    const day = keep ? undefined : dayOf(values.endDate && values.endDate >= (values.startDate ?? "") ? values.endDate : values.startDate)
    change({ start: value, ...(!keep && { end: day ? leaveEndChoices(day, value).at(-1)?.stamp ?? null : null }) }, "start")
  }

  function chooseEndDay(value: string | null) {
    const day = dayOf(value)
    if (!day) return
    change({ endDate: day.date, end: leaveEndChoices(day, values.start ?? undefined).at(-1)?.stamp ?? null }, "end")
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      const target = fields.current?.querySelector<HTMLElement>(
        "[data-problem] button, [data-problem] textarea, [data-problem] input[data-slot='date-input-segment']")
      target?.focus()
    })
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setAttempted(true)
    setError("")
    if (Object.keys(problems).length) {
      focusFirstProblem()
      return
    }
    const firstProblem = covered?.problems[0]
    const coverIssue = !chosen.length ? undefined : !current ? "正在確認代班人，請稍候再送出。"
      : current.error ?? (firstProblem && `${dayLabel(firstProblem.date)}：${firstProblem.problem}`)
    if (period || coverIssue) {
      setError(period ?? coverIssue ?? "")
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const type = values.type as LeaveType
    const reason = trimLeaveText(values.reason)
    const lateReason = late ? trimLeaveText(values.lateReason) : ""
    const body: LeavePost = {
      action: "leaveSubmit", type,
      ...(byDay ? { byDay, firstDate: values.firstDay ?? "", lastDate: values.lastDay ?? "" }
        : { startsAt: form.startsAt, endsAt: form.endsAt }),
      ...(reason && { reason }), ...(lateReason && { lateReason }), ...(previous && { previousCaseId: previous.caseId }),
      ...(chosen.length > 0 && { substitutes: chosen }),
    }
    setSending(true)
    const result = await postLeave<{ caseId: string }>(body, identity)
    setSending(false)
    if ("error" in result || !result.caseId) {
      setError("error" in result ? result.error : unavailable)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const first = "error" in route ? undefined : route.steps.find((step) => step.action === "approve" && step.employee)
    const when = byDay ? longLeaveRangeLabel(values.firstDay ?? "", values.lastDay ?? "")
      : leaveRangeLabel(stampMoment(form.startsAt), stampMoment(form.endsAt))
    onSent(result.caseId, {
      title: `已${previous ? "重新" : ""}送出請假申請`,
      facts: [["假別", leaveTypeLabels[type]], ["時間", when],
        [byDay ? "天數" : "時數", quote && (byDay ? `${quote.days} 天` : formatLeaveHours(quote.minutes))]],
      text: <NextStep waitFor={people.map((person) => person.name)} agreeTo="代班" signer={first?.employee} />,
    })
  }

  return <>
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
        {!previous && <RadioGroup className={`${shared.radioGroup} ${styles.modes}`} aria-label="請假方式" value={byDay ? "day" : "shift"} onValueChange={changeMode}>
          {modes.map(({ value, label, Icon: ModeIcon }) => <label className={shared.radioOption} key={value}>
            <Radio value={value} aria-label={label}><RadioIndicator /></Radio>
            <ModeIcon size={18} aria-hidden="true" /><span>{label}</span>
          </label>)}
        </RadioGroup>}
        <Field name="type" invalid={shown("type") ? true : undefined} className={shared.field} data-problem={shown("type") ? "" : undefined}>
          <FieldLabel className={panel.label}>假別<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Select items={byDay ? longTypeItems : typeItems} value={values.type} placeholder="請選擇假別" required presentation="auto"
            onValueChange={(next) => change({ type: next as LeaveType | null }, "type")}>
            <SelectTrigger className={`${panel.trigger} ${styles.type}`}>
              <SelectValue className={panel.triggerValue} />
              <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
              {(byDay ? longTypeItems : typeItems).map((item) => (
                <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
                  <span className={panel.value}>{item.label}</span>
                  <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {balanceHint && !shown("type") && <p className={styles.hint}>{balanceHint}</p>}
          {shown("type") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("type")}</FieldError>}
        </Field>
        {byDay ? <div className={styles.longDays}>
          <LongDay name="firstDate" label="開始日" value={values.firstDay} problem={shown("startsAt")}
            onTouch={() => setTouched((now) => ({ ...now, start: true }))} onChange={(firstDay) => change({ firstDay })} />
          <LongDay name="lastDate" label="結束日" value={values.lastDay} problem={shown("endsAt")}
            onTouch={() => setTouched((now) => ({ ...now, end: true }))} onChange={(lastDay) => change({ lastDay })} />
        </div> : <>
        {!leaveDays && <Notice tone="error" text="暫時無法讀取可請假的日子，請稍後再試。" />}
        <Moment id={`${id}-start`} label="開始" problem={shown("startsAt")} days={startDays} date={values.startDate}
          dayPlaceholder={startDays.length ? "請選擇日期" : noStartDayText(month, today, rostered)} times={startChoices} time={values.start}
          onTouch={() => setTouched((now) => ({ ...now, start: true }))} onDate={chooseStartDay} onTime={chooseStart} />
        <Moment id={`${id}-end`} label="結束" problem={shown("endsAt")} days={endDays} date={values.endDate}
          dayPlaceholder={values.start ? "請選擇日期" : "請先選開始時間"} times={endChoices} time={values.end}
          onTouch={() => setTouched((now) => ({ ...now, end: true }))} onDate={chooseEndDay}
          onTime={(end) => change({ end }, end ? "end" : undefined)} />
        </>}
        {quotable && <QuotePanel quoted={spanned} period={period} cover={(shift) => shift.candidates &&
          <CoverChoice shift={shift} value={picked[shift.date]} problem={coverProblems.get(shift.date)}
            onChange={(employeeId) => pick(shift.date, employeeId)} />} />}
        {chosen.length > 0 && <div className={styles.quote}>
          <strong className={panel.label}>代班後的班表</strong>
          <div role="status">
            {!current && <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在確認代班人…</p>}
            {current?.error && <p className={look.warning}>{current.error}</p>}
          </div>
          {covered && <RosterChanges changes={covered.changes} />}
        </div>}
        <Field name="reason" invalid={shown("reason") ? true : undefined} className={shared.field}
          data-problem={shown("reason") ? "" : undefined}>
          <FieldLabel className={panel.label}>請假說明</FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize value={values.reason}
            placeholder={`例如看診、家中有事，最多 ${leaveTextLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, reason: true }))}
            onChange={(event) => change({ reason: event.target.value })} />
          {shown("reason") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("reason")}</FieldError>}
        </Field>
        {late && <Field name="lateReason" invalid={shown("lateReason") ? true : undefined} className={shared.field}
          data-problem={shown("lateReason") ? "" : undefined}>
          <FieldLabel className={panel.label}>補申請原因<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={2} autoResize required value={values.lateReason}
            placeholder={`請假已開始，請說明未事先申請的原因，最多 ${leaveTextLimit} 字`} enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, lateReason: true }))}
            onChange={(event) => {
              const lateReason = event.target.value
              change({ lateReason }, trimLeaveText(lateReason) ? "lateReason" : undefined)
            }} />
          {shown("lateReason") &&
            <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("lateReason")}</FieldError>}
        </Field>}
        <RoutePreview route={people.length && !("error" in route) ? withConfirmSteps(route, people) : route} />
      </div>
      <div className={shared.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="primary" disabled={sending} focusableWhenDisabled>
          <Send size={18} aria-hidden="true" /><span>{previous ? "重新送出" : "送出申請"}</span>
        </Button>
      </div>
    </form>
  </>
}

/** The first or the last day of 長假, or the last one 銷假 leaves; any day can be typed, so the check waits until focus leaves the date. */
export function LongDay({ name, label, value, problem, onTouch, onChange }: {
  name: string
  label: string
  value: string | null
  problem?: string
  onTouch(): void
  onChange(value: string | null): void
}) {
  return (
    <Field name={name} invalid={problem ? true : undefined} className={shared.field} data-problem={problem ? "" : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onTouch()
      }}>
      <FieldLabel className={panel.label}>{label}<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
      <DateInput className={`${draft.note} ${styles.longDate}`} locale="zh-TW" value={value} required onValueChange={onChange} />
      {problem && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</FieldError>}
    </Field>
  )
}

/** The day and time a leave starts or ends, each picked from what the roster allows; touched once focus leaves both. */
function Moment({ id, label, problem, days, date, dayPlaceholder, times, time, onTouch, onDate, onTime }: {
  id: string
  label: "開始" | "結束"
  problem?: string
  days: LeaveDay[]
  date: string | null
  dayPlaceholder: string
  times: TimeChoice[]
  time: string | null
  onTouch(): void
  onDate(value: string | null): void
  onTime(value: string | null): void
}) {
  return (
    <fieldset className={styles.moment} data-problem={problem ? "" : undefined} aria-describedby={problem ? `${id}-error` : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onTouch()
      }}>
      <legend className={panel.label}>{label}時間<span className="required-mark" aria-hidden="true">*</span></legend>
      <div className={styles.momentParts}>
        <Choice label={`${label}日期`} className={styles.dayChoice} value={date} placeholder={dayPlaceholder} onChange={onDate}
          items={days.map((day) => ({ value: day.date, label: leaveDayLabel(day) }))} />
        <Choice label={label} className={styles.timeChoice} value={time} placeholder={date ? "沒有可選的時間" : "時間"} onChange={onTime}
          items={times.map((item) => ({ value: item.stamp, label: item.label }))} />
      </div>
      {problem && <p id={`${id}-error`} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</p>}
    </fieldset>
  )
}

type ChoiceItem = { value: string; label: string; detail?: string; note?: string }

/**
 * A single choice from a list or from named groups, as a sheet on small touch screens; without choices it explains why in
 * its placeholder. detail and note: what a choice comes with, beside it in the list, the note on a line of its own.
 */
export function Choice({ label, items: list = [], groups, value, placeholder, className, required = true, onChange }: {
  label: string
  items?: ChoiceItem[]
  groups?: { label: string; items: ChoiceItem[] }[]
  value: string | null
  placeholder: string
  className?: string
  required?: boolean
  onChange(value: string | null): void
}) {
  const items = groups?.flatMap((group) => group.items) ?? list
  const option = (item: ChoiceItem) => (
    <SelectItem className={panel.option} key={item.value} value={item.value} label={item.label}>
      <span className={panel.value}>{item.label}</span>
      {item.detail && <span className={panel.optionDetail}>{item.detail}{item.note && <span className={panel.optionNote}>{item.note}</span>}</span>}
      <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
    </SelectItem>
  )
  return (
    <Select items={items} value={value} placeholder={placeholder} required={required} presentation="auto" disabled={!items.length}
      onValueChange={(next) => onChange(typeof next === "string" ? next : null)}>
      <SelectTrigger className={`${panel.trigger} ${className ?? ""}`} aria-label={label}>
        <SelectValue className={panel.triggerValue} />
        <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {groups ? groups.map((group) => (
          <SelectGroup key={group.label}>
            <SelectGroupLabel className={panel.optionGroup}>{group.label}</SelectGroupLabel>
            {group.items.map(option)}
          </SelectGroup>
        )) : items.map(option)}
      </SelectContent>
    </Select>
  )
}

/**
 * The shifts the period meets and the hours each gives, kept up to date as the period changes, each with its 代班人
 * choice when cover gives one. 長假 counts its days, then the hours of the shifts already rostered. Only the total and the
 * problems are announced, not the choices.
 */
function QuotePanel({ quoted, period, cover }: { quoted?: Quoted; period?: string; cover?(shift: LeaveShift): ReactNode }) {
  const quote = quoted?.quote
  return (
    <div className={styles.quote}>
      <strong className={panel.label}>受影響班次</strong>
      <div role="status" aria-live="polite">
        {!quoted && <p className={styles.quoteWait}><LoaderCircle className={styles.spin} size={16} aria-hidden="true" />正在計算請假時間…</p>}
        {quoted?.error && <p className={look.warning}>{quoted.error}</p>}
        {quote && quote.days !== undefined ? <>
          <p className={styles.quoteTotal}>共 <strong>{quote.days} 天</strong></p>
          <p>{[quote.minutes > 0 && `已排班次 ${formatLeaveHours(quote.minutes)}`,
            quote.unrosteredDays ? `${quote.unrosteredDays} 天還沒有已生效的班表` : quote.minutes === 0 && "期間沒有排班"].filter(Boolean).join("，")}</p>
        </> : quote && quote.missingDates.length === 0 && <p className={styles.quoteTotal}>共 <strong>{formatLeaveHours(quote.minutes)}</strong></p>}
        {quote && period && <p className={look.warning}>{period}</p>}
      </div>
      {quote && quote.shifts.length > 0 && <ul className={styles.quoteShifts}>
        {quote.shifts.map((shift) => <QuoteShift key={shift.date} shift={shift}>{cover?.(shift)}</QuoteShift>)}
      </ul>}
    </div>
  )
}

export function QuoteShift({ shift, children }: { shift: LeaveShift; children?: ReactNode }) {
  return <li>
    <span>{leaveShiftLabel(shift)}</span>
    <span className={look.badge} data-tone={shift.whole ? "notice" : "neutral"}>{shift.whole ? "整班 " : ""}{formatLeaveHours(shift.minutes)}</span>
    {children}
  </li>
}

/**
 * The 代班人 of one shift: 不指定, or a colleague of the unit who is off that day and free to take it; a shift only partly
 * taken is covered for that part. Not required.
 */
function CoverChoice({ shift, value, problem, onChange }: {
  shift: LeaveShift
  value?: number
  problem?: string
  onChange(employeeId: number | null): void
}) {
  const people = shift.candidates ?? []
  const label = `${dayLabel(shift.date)}的代班人`
  if (!people.length) return <p className={styles.cover}><span className={styles.coverLabel}>代班人</span>當天沒有可代班的同仁</p>
  const items = [{ value: "none", label: "不指定" }, ...people.map((person) => ({ value: String(person.employeeId), label: person.name }))]
  const selected = value !== undefined && people.some((person) => person.employeeId === value) ? String(value) : "none"
  return (
    <div className={styles.cover} data-problem={problem ? "" : undefined}>
      <span className={styles.coverLabel} aria-hidden="true">代班人</span>
      <Choice label={label} className={styles.coverChoice} value={selected} placeholder="不指定" required={false} items={items}
        onChange={(next) => onChange(next && next !== "none" ? Number(next) : null)} />
      {problem && <p className={look.warning}>{problem}</p>}
    </div>
  )
}

/** Each 代班人 once, in the order of the first shift they cover, with whether they agreed. */
function coverAnswers(substitutes: LeaveSubstitute[]) {
  return substitutes.filter((entry, index) => substitutes.findIndex((other) => other.employeeId === entry.employeeId) === index)
}

/**
 * What a leave asks for: the type, the time, the shifts it took hours from when it was sent, the 代班人 with whether each
 * agreed, and why. A 代班人 sees 請假 for the type, and is told whose shifts they are. Shortened by 銷假 it also shows
 * when it would have ended, and cancellations links its 銷假 cases.
 */
export function LeaveContent({ leave, applicant, cancellations = [] }: {
  leave: LeaveRequestBody
  applicant?: LeaveCase["applicant"]
  cancellations?: LeaveCancellation[]
}) {
  const { annual, comp, substitutes } = leave
  return (
    <dl className={look.facts}>
      {applicant && <div><dt>申請人</dt><dd>{[applicant.name, applicant.unit].filter(Boolean).join("・")}</dd></div>}
      <div><dt>假別</dt><dd>{leave.type ? leaveTypeLabels[leave.type] : "請假"}</dd></div>
      {leave.byDay ? <>
        <div><dt>長假期間</dt><dd>{leavePeriodLabel(leave)}</dd></div>
        <div><dt>天數</dt><dd>共 {leave.days} 天</dd></div>
        {leave.originalEndsAt && <div><dt>原訂結束</dt><dd>
          {dayLabel(longLeaveDates({ startsAt: leave.startsAt, endsAt: leave.originalEndsAt }).last)}</dd></div>}
      </> : <>
        <div><dt>時間</dt><dd>{leavePeriodLabel(leave)}</dd></div>
        <div><dt>時數</dt><dd>{formatLeaveHours(leave.minutes)}</dd></div>
        {leave.originalEndsAt && <div><dt>原訂結束</dt><dd>
          {dayLabel(taipeiStamp(leave.originalEndsAt).slice(0, 10))}{taipeiStamp(leave.originalEndsAt).slice(11)}</dd></div>}
      </>}
      <div><dt>{leave.byDay ? "送出時已排班次" : "受影響班次"}</dt><dd>{leave.shifts.length
        ? <ul className={styles.quoteShifts}>{leave.shifts.map((shift) => <QuoteShift key={shift.date} shift={shift} />)}</ul> : "沒有"}</dd></div>
      {substitutes.length > 0 && <div><dt>代班人</dt><dd>
        <ul className={look.badges}>{coverAnswers(substitutes).map((entry) => (
          <li key={entry.employeeId} className={look.badge} data-tone={coverStatusTones[entry.status]}>
            {entry.name} {coverStatusLabels[entry.status]}</li>))}</ul>
        <RosterChanges changes={substitutes.map((entry) => entry.change)} /></dd></div>}
      {annual && annual.balanceMinutes !== null && <div><dt>特休</dt><dd>餘額 {formatLeaveHours(annual.balanceMinutes)}
        {annual.afterMinutes !== null && `，核准後剩 ${formatLeaveHours(annual.afterMinutes)}`}</dd></div>}
      {comp && <div><dt>補休</dt><dd>餘額 {formatLeaveDuration(comp.balanceMinutes)}
        {comp.afterMinutes !== null && `，核准後剩 ${formatLeaveDuration(comp.afterMinutes)}`}</dd></div>}
      {leave.reason && <div><dt>請假說明</dt><dd>{leave.reason}</dd></div>}
      {leave.lateReason && <div><dt>補申請原因</dt><dd>{leave.lateReason}</dd></div>}
      {cancellations.length > 0 && <div><dt>銷假</dt><dd><ul className={styles.quoteShifts}>
        {cancellations.map((item) => <li key={item.caseId}>
          <PortalLink href={`/leave?case=${item.caseId}`}>{item.endsAt
            ? `提前結束，改為 ${cancelPeriods({ byDay: leave.byDay, startsAt: leave.startsAt, endsAt: item.endsAt,
              beforeEndsAt: item.beforeEndsAt }).after}` : "全部銷假"}</PortalLink>
          <span className={look.badge} data-tone={leaveStatusTones[item.status]}>{leaveStatusLabels[item.status]}</span>
        </li>)}
      </ul></dd></div>}
    </dl>
  )
}

/**
 * The actions on a leave or 調班 case: the applicant withdraws it before anyone acted, or changes and sends it again or
 * cancels it after a return; the colleague asked to swap or cover agrees or declines while it waits for them.
 */
export function LeaveCaseActions({ detail, annual, comp, today, workDays, leaveDays, month, route }: {
  detail: LeaveCase | SwapCase
  annual?: AnnualLeaveBalance
  comp?: CompLeaveBalance
  today?: string
  workDays?: MyLeaves["workDays"]
  leaveDays?: LeaveDay[]
  /** The month the case is in, where a leave sent again starts. */
  month: string
  route: LeaveRoute | LeaveFailure
}) {
  const router = useRouter()
  const [moving, startMove] = useTransition()
  const [notice, setNotice] = useState("")
  const kind: Kind = detail.type === "shift_swap" ? "swap" : "leave"
  const identity = useRosterIdentity()
  const refresh = () => startMove(() => router.refresh())
  const about: Pick<Message, "facts" | "move"> = detail.type === "shift_swap" ? { move: swapMove(detail.swap) }
    : { facts: [["假別", detail.leave.type && leaveTypeLabels[detail.leave.type]], ["時間", leavePeriodLabel(detail.leave)]] }
  // A colleague who declined is not asked again unless chosen again.
  const previous = !detail.canResubmit ? undefined : detail.type === "shift_swap"
    ? { kind: "swap" as const, caseId: detail.caseId, ...detail.swap, declined: detail.steps.some((step) => step.status === "declined") }
    : detail.leave.type && {
      kind: "leave" as const, caseId: detail.caseId, type: detail.leave.type, byDay: detail.leave.byDay, startsAt: detail.leave.startsAt,
      endsAt: detail.leave.endsAt, reason: detail.leave.reason, lateReason: detail.leave.lateReason,
      substitutes: detail.leave.substitutes.filter(({ status }) => status !== "declined").map(({ date, employeeId }) => ({ date, employeeId })),
    }
  return (
    <div className={look.actions}>
      <LoadingFeedback message={moving ? `正在開啟${nouns[kind]}…` : undefined} />
      <div className={styles.status} role="status">{notice && <Notice tone="done" text={notice} />}</div>
      {detail.canWithdraw && <WithdrawAction caseId={detail.caseId} kind={kind} {...about} onDone={refresh} />}
      {detail.canDrop && !detail.canResubmit && <OnlyDrop past={detail.type === "shift_swap" ? "調班日期已過" : undefined} />}
      {previous && annual && comp && today && workDays && <LeaveDialog annual={annual} comp={comp} today={today} workDays={workDays} leaveDays={leaveDays} month={month}
        route={route} previous={previous} onDone={(caseId) => startMove(() => router.push(`/leave?case=${caseId}`))} />}
      {detail.canDrop && <DropAction noun={nouns[kind]} endpoint="/api/leave" {...about} onDone={refresh}
        post={() => postLeave<object>({ action: "leaveWithdraw", caseId: detail.caseId, returned: true }, identity)} />}
      {detail.canConfirm && <SwapDecision caseId={detail.caseId} kind={kind === "swap" ? "swap" : "substitute"}
        subject={confirmationSummary({ kind: kind === "swap" ? "swap" : "substitute", applicant: detail.applicant })} onDone={setNotice} />}
    </div>
  )
}

export function WithdrawAction({ caseId, kind, facts, move, onDone }: Pick<Message, "facts" | "move"> & {
  caseId: string
  kind: Kind | "cancel"
  onDone(): void
}) {
  const texts = withdrawals[kind]
  const identity = useRosterIdentity()
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  const safe = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    setError("")
    if (done) {
      setDone(false)
      onDone()
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setSending(true)
    const result = await postLeave<object>({ action: "leaveWithdraw", caseId }, identity)
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <ResultView message={{ tone: "back", title: `已取回${texts.noun}`, text: texts.done }} />
  else content = <>
    <ConfirmHead icon={Undo2} message={{ tone: "back", title: `確認取回${texts.noun}`, facts, move, text: <p>{texts.text}</p> }} />
    <form className={draft.form} method="post" action="/api/leave" onSubmit={send} aria-busy={sending}>
      <div className={draft.fields}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
      </div>
      <div className={shared.formActions}>
        <DialogClose ref={safe} render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <X size={18} aria-hidden="true" /><span>取消</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="neutral" disabled={sending} focusableWhenDisabled>
          <Undo2 size={18} aria-hidden="true" /><span>確認取回</span>
        </Button>
      </div>
    </form>
  </>

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) setOpen(true)
      else close()
    }}>
      <LoadingFeedback message={sending ? `正在取回${texts.noun}…` : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Undo2 size={18} aria-hidden="true" /><span>取回</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => safe.current}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}
