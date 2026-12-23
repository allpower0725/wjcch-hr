"use client"

import { Fragment, useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { Textarea } from "@ui-sdk/react/textarea"
import { TimeInput } from "@ui-sdk/react/time-input"
import { Check, ChevronLeft, ChevronRight, CircleAlert, ClipboardList, Eye, FilePen, Fingerprint, Send, Timer, Undo2, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import {
  clock, dayLabel, monthLabel, pointSide, shiftName, shiftPoints, shiftTimes, type AttendanceShift, type ShiftPoint,
} from "../lib/attendance"
import {
  askedEnds, askedOvertimeEnds, correctionEnds, correctionPoints, correctionProblems, correctionStatusLabels, correctionStatusTones,
  correctionTimeNote, endsText, judgedEnd, judgedEnds, overtimeCorrection, postedTimes, requestedEnds, resolveCorrectionEnd,
  taipeiClock, trimCorrectionReason, type CorrectionApplication, type CorrectionCase, type CorrectionEnd, type CorrectionFailure, type CorrectionInput,
  type CorrectionMonth, type CorrectionPost, type CorrectionRequestBody, type CorrectionRoute, type CorrectionShift,
  type CorrectionTimes, type OvertimeCorrectionApplication, type OvertimeCorrectionBody, type OvertimeCorrectionCase,
  type OvertimeCorrectionItem,
} from "../lib/punch-correction"
import { formatMinutes, overtimeDate, overtimePeriod, overtimeTimes } from "../lib/overtime"
import type { ApprovalStep } from "../lib/roster-approval"
import { offsetMonth } from "../lib/roster-calendar"
import { useRosterIdentity } from "./admin-identity-controls"
import { EmptyDayArt } from "./calendar-art"
import { LoadingFeedback, PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-corrections.module.css"

gsap.registerPlugin(useGSAP)

const timestamp = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" })
const unavailable = "無法確認補打卡是否已處理，請重新載入查看後再試。"

let lastShown: { month: string; from?: string; at: number } | undefined

/** 1 or -1 when the month was just turned forward or back, so the lists slide in from that side; 0 on first load. */
function slideDirection(month: string) {
  const now = performance.now()
  if (lastShown?.month !== month) lastShown = { month, from: lastShown?.month, at: now }
  const { from, at } = lastShown
  if (!from || now - at > 1500) return 0
  return month > from ? 1 : -1
}

async function postCorrection(body: CorrectionPost, identity: string): Promise<{ caseId?: string } | { error: string }> {
  try {
    const response = await fetch("/api/corrections", {
      method: "POST",
      headers: { "Content-Type": "application/json", [rosterIdentityHeader]: identity },
      body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) return { error: result?.error || unavailable }
    return result
  } catch {
    return { error: unavailable }
  }
}

/**
 * One month of 補打卡 (this or last month) for the signed-in employee or the person an administrator switched to: the
 * shifts and approved overtime with an end that can still be corrected, and the corrections sent for the month.
 */
export function PunchCorrections({ data, route, waitingBefore, initialDate, missingDate, initialOvertime, missingOvertime }: {
  data: CorrectionMonth
  route: CorrectionRoute | CorrectionFailure
  /** What the 關注標籤 of the home page card counts in the month before, named on 上個月. */
  waitingBefore: number
  /** A listed shift whose application dialog opens on load. */
  initialDate?: string
  /** A date asked for that has nothing to correct and no application. */
  missingDate?: string
  /** Listed overtime whose application dialog opens on load. */
  initialOvertime?: string
  /** Overtime was asked for that has nothing to correct and no application. */
  missingOvertime?: boolean
}) {
  const { month, firstMonth, lastMonth, hasAccount, exempt, shifts } = data
  const router = useRouter()
  const root = useRef<HTMLDivElement>(null)
  const lists = useRef<HTMLDivElement>(null)
  const [refreshing, startRefresh] = useTransition()
  const listed: Listed[] = exempt || !hasAccount ? [] : [
    ...shifts.map((item) => ({ item })),
    ...(data.overtime ?? []).map((overtime) => ({ item: overtimeCorrection(overtime), overtime })),
  ].sort((first, second) => second.item.shift.start!.localeCompare(first.item.shift.start!))
  const applications = [...data.applications, ...(data.overtimeApplications ?? [])]
    .sort((first, second) => second.submittedAt.localeCompare(first.submittedAt))
  const pending = applications.filter((item) => item.status === "submitted").length
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)
  const refresh = () => startRefresh(() => router.refresh())

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(lists.current, { xPercent: 6 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
      gsap.from("[data-correction-art]", {
        scale: 0.88, opacity: 0, duration: 0.5, ease: "back.out(1.7)", transformOrigin: "50% 60%", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [month] })

  return (
    <div ref={root} className={styles.layout}>
      <LoadingFeedback message={refreshing ? "正在更新補打卡…" : undefined} />
      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="corrections-month">
        <div className={styles.heroText}>
          <h2 id="corrections-month" className={styles.month}>{monthLabel(month)}</h2>
          <dl className={styles.stats}>
            <div data-stat><dt>需補打卡</dt><dd><span className={styles.big}>{listed.length}</span> 筆</dd></div>
            <div data-stat><dt>簽核中</dt><dd><span className={styles.big}>{pending}</span> 件</dd></div>
          </dl>
          <p className={styles.breakdown} data-stat>可申請本月與上個月的補打卡。上班遲到可隨時申請，其他問題在該段上班時間（含相連加班）結束 30 分鐘後申請。</p>
        </div>
        <CorrectionArt className={styles.art} />
      </section>

      <nav className={styles.toolbar} aria-label="月份">
        <MonthLink month={previous} enabled={previous >= firstMonth} label="上個月" waiting={waitingBefore} />
        <MonthLink month={next} enabled={next <= lastMonth} label="下個月" />
      </nav>

      {missingDate && <p className="notice info">{dayLabel(missingDate)}沒有需要補打卡的上班或下班，也沒有補打卡申請。</p>}
      {missingOvertime && <p className="notice info">這件加班沒有需要補打卡的上班或下班，也沒有補打卡申請。</p>}

      <div ref={lists} className={styles.lists}>
        <section className={`${panel.panel} ${styles.section}`} aria-labelledby="corrections-shifts">
          <div className={styles.heading}>
            <h2 id="corrections-shifts" className={styles.title}>需補打卡的班次與加班</h2>
            {!exempt && hasAccount && <span className={panel.count}>{listed.length} 筆</span>}
          </div>
          {exempt ? <p className={styles.note}>您不需打卡，不需申請補打卡。</p>
            : !hasAccount ? <p className="notice error">尚未設定打卡帳號，卡機上的打卡無法對應到您，請洽系統管理者。</p>
              : listed.length === 0 ? <Empty text="這個月沒有需要補打卡的班次或加班。" />
                : <ul className={styles.items}>
                  {listed.map(({ item, overtime }) => <li key={overtime?.caseId ?? item.date} className={styles.item} data-tone="issue">
                    <span className={styles.itemIcon}>
                      {overtime ? <Timer size={20} aria-hidden="true" /> : <Fingerprint size={20} aria-hidden="true" />}</span>
                    <div className={styles.itemBody}>
                      <h3 className={styles.itemTitle}>{itemName(item)}</h3>
                      <ul className={styles.badges}>
                        {correctionEnds(item).map((end) => <li key={end.end} className={styles.badge} data-tone={end.tone}>{end.label}</li>)}
                      </ul>
                      <p className={styles.itemMeta}>{shiftTimes(item.shift, item.date).join("、")}
                        {overtime && ` · 目前認列 ${formatMinutes(overtime.result.minutes)}`}</p>
                    </div>
                    <div className={styles.itemAction}>
                      <CorrectionDialog item={item} route={route} onDone={refresh}
                        initiallyOpen={overtime ? overtime.caseId === initialOvertime : item.date === initialDate} />
                    </div>
                  </li>)}
                </ul>}
        </section>

        {(applications.length > 0 || (!exempt && hasAccount)) &&
          <section className={`${panel.panel} ${styles.section}`} aria-labelledby="corrections-applications">
            <div className={styles.heading}>
              <h2 id="corrections-applications" className={styles.title}>我的申請</h2>
              <span className={panel.count}>{applications.length} 件</span>
            </div>
            {applications.length === 0 ? <Empty text="這個月還沒有補打卡申請。" />
              : <ul className={styles.items}>{applications.map((item) => <ApplicationItem key={item.caseId} item={item} />)}</ul>}
          </section>}
      </div>
    </div>
  )
}

type Listed = { item: CorrectionShift; overtime?: OvertimeCorrectionItem }

/** 12 月 9 日（三） A 班, or 12 月 22 日（二）加班 */
const itemName = ({ date, shift, overtimeCaseId }: CorrectionShift) => dayLabel(date) + (overtimeCaseId ? "加班" : ` ${shiftName(shift)}`)

function ApplicationItem({ item }: { item: CorrectionApplication | OvertimeCorrectionApplication }) {
  const overtime = "overtimeCaseId" in item
  const name = overtime ? `${dayLabel(overtimeDate(item.startsAt))}加班` : `${dayLabel(item.date)} ${shiftName(item.shift)}`
  const asked = overtime ? askedOvertimeEnds(item, item.startsAt) : requestedEnds(item, item.date)
  return (
    <li className={styles.item}>
      <span className={styles.itemIcon}><ClipboardList size={20} aria-hidden="true" /></span>
      <div className={styles.itemBody}>
        <h3 className={styles.itemTitle}>{name}</h3>
        <ul className={styles.badges}>
          <li className={styles.badge} data-tone={correctionStatusTones[item.status]}>{correctionStatusLabels[item.status]}</li>
        </ul>
        <p className={styles.itemMeta}>{overtime && `${overtimeTimes(item.startsAt, item.endsAt)} · `}<Ends texts={asked} separator="、" /></p>
        <p className={styles.itemMeta}>送出 <time dateTime={item.submittedAt}>{timestamp.format(new Date(item.submittedAt))}</time>
          {item.status === "submitted" && item.assignee && ` · 目前簽核人 ${item.assignee}`}</p>
        {item.blockReason && item.status === "submitted" && <p className={styles.warning}>{item.blockReason}</p>}
      </div>
      <div className={styles.itemAction}>
        <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${overtime ? name : dayLabel(item.date)}的補打卡申請`}
          render={<PortalLink href={`/corrections?case=${item.caseId}`} />}>
          <Eye size={18} aria-hidden="true" /><span>查看</span>
        </Button>
      </div>
    </li>
  )
}

function MonthLink({ month, enabled, label, waiting = 0 }: {
  month: string
  enabled: boolean
  label: "上個月" | "下個月"
  waiting?: number
}) {
  const back = label === "上個月"
  const Icon = back ? ChevronLeft : ChevronRight
  const content = <>
    {back && <Icon size={20} aria-hidden="true" />}
    <span className={styles.navText}>{label}</span>
    {waiting > 0 && <span className={styles.navCount}>{waiting}</span>}
    {!back && <Icon size={20} aria-hidden="true" />}
  </>
  return enabled
    ? <Button className={`${buttons.basic} ${styles.navButton}`} data-tone="neutral"
      aria-label={waiting > 0 ? `${label} ${waiting} 件待處理` : label}
      render={<PortalLink href={`/corrections?month=${month}`} />}>{content}</Button>
    : <Button className={`${buttons.basic} ${styles.navButton}`} data-tone="neutral" aria-label={label} disabled>{content}</Button>
}

function Empty({ text }: { text: string }) {
  return <div className={styles.empty}><EmptyDayArt className={styles.emptyArt} /><p>{text}</p></div>
}

/** A fingerprint on a time card, in the site's blues with the warm accent on its tick. */
function CorrectionArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 84" aria-hidden="true" focusable="false" data-correction-art>
      <ellipse cx="60" cy="77" rx="42" ry="5" fill="#eaf3ff" />
      <rect x="28" y="10" width="56" height="62" rx="10" fill="#fff" stroke="#81a9dc" strokeWidth="2.5" />
      <path d="M38 22h20" stroke="#b8d4f4" strokeWidth="3" strokeLinecap="round" />
      <g fill="none" strokeLinecap="round" strokeWidth="2.5">
        <path d="M44 58c-2-4-3-8-3-13a15 15 0 0 1 30 0v3" stroke="#386da7" />
        <path d="M50 62c-2-5-3-10-3-17a9 9 0 0 1 18 0c0 6-1 10-2 14" stroke="#81a9dc" />
        <path d="M56 63c-1-5-2-11-2-18a2 2 0 0 1 4 0c0 7 1 12 3 16" stroke="#2b598b" />
      </g>
      <circle cx="88" cy="22" r="11" fill="#f6ddd2" stroke="#e4b6a2" strokeWidth="2" />
      <path d="M83 22l4 4 6-8" fill="none" stroke="#2b598b" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M18 48c4-4 10-4 12 2-4 4-10 3-12-2z" fill="#b8d4f4" />
    </svg>
  )
}

type Previous = CorrectionTimes & { caseId: string; reason: string }

/** The application dialog for one shift or overtime, opened from its 申請 button, or 修改後重新送出 when previous is a returned case. */
export function CorrectionDialog({ item, route, initiallyOpen, previous, onDone }: {
  item: CorrectionShift
  route: CorrectionRoute | CorrectionFailure
  initiallyOpen?: boolean
  previous?: Previous
  onDone(caseId: string): void
}) {
  const [open, setOpen] = useState(Boolean(initiallyOpen))
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ caseId: string; text: string }>()
  const [formKey, setFormKey] = useState(0)
  const Icon = previous ? FilePen : Fingerprint

  function close() {
    setOpen(false)
    setFormKey((key) => key + 1)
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
      <LoadingFeedback message={sending ? "正在送出補打卡申請…" : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="primary"
        aria-label={previous ? undefined : `申請${item.overtimeCaseId ? itemName(item) : dayLabel(item.date)}的補打卡`}>
        <Icon size={18} aria-hidden="true" /><span>{previous ? "修改後重新送出" : "申請"}</span>
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${styles.dialog}`}>
        <div className={draft.dialogStack}>
          {sent ? <Done title={previous ? "已重新送出補打卡申請" : "已送出補打卡申請"} text={sent.text} />
            : <CorrectionForm key={formKey} item={item} route={route} previous={previous} sending={sending} setSending={setSending}
              onSent={(caseId, text) => setSent({ caseId, text })} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function Done({ title, text }: { title: string; text: string }) {
  const close = useRef<HTMLButtonElement>(null)
  const message = useId()
  // The form that had focus is gone; move focus to the way out, which also reads the result.
  useEffect(() => { close.current?.focus() }, [])
  return <>
    <DialogTitle className={draft.dialogTitle}>{title}</DialogTitle>
    <DialogDescription id={message} className={`${draft.description} ${styles.result}`}>{text}</DialogDescription>
    <div className={shared.formActions}>
      <DialogClose ref={close} render={<Button />} className={buttons.basic} data-tone="primary" aria-describedby={message}>
        <Check size={18} aria-hidden="true" /><span>完成</span>
      </DialogClose>
    </div>
  </>
}

/** Why an end of the shift cannot be ticked. */
function endBlock(item: CorrectionShift, { key, side, point, phase }: ShiftPoint) {
  if (item.pending[key]) return "補打卡簽核中"
  if (point.corrected) return "已核准補打卡"
  if (point.state === "pending" || point.state === "syncing" || (side === "out" && point.state === "early" && phase !== "closed")) {
    return key === "in" || key === "out" ? "班次（含相連加班）結束 30 分鐘後才能申請" : "該段（含相連加班）結束 30 分鐘後才能申請"
  }
  return "不需補打卡"
}

/** Ends in a row; a line breaks between two of them before it breaks within one. */
export const Ends = ({ texts, separator }: { texts: string[]; separator: string }) => texts.map((text, index) =>
  <Fragment key={text}><span className={styles.end}>{text}{index < texts.length - 1 && separator.trimEnd()}</span>{separator.endsWith(" ") && " "}</Fragment>)

/** When the roster has an end of the shift, as the time the form starts from. */
function scheduledTime(end: CorrectionEnd, shift: AttendanceShift) {
  const side = pointSide(end)
  const item = shift.breaks?.find(({ no }) => `${side}${no}` === end)
  const at = item ? (side === "in" ? item.end : item.start) : side === "in" ? shift.start : shift.end
  return at ? taipeiClock(at) : null
}

function CorrectionForm({ item, route, previous, sending, setSending, onSent }: {
  item: CorrectionShift
  route: CorrectionRoute | CorrectionFailure
  previous?: Previous
  sending: boolean
  setSending(value: boolean): void
  onSent(caseId: string, text: string): void
}) {
  const identity = useRosterIdentity()
  const id = useId()
  const { date, shift, overtimeCaseId } = item
  const points = correctionPoints(item)
  const [initial] = useState<CorrectionInput>(() => {
    const before = previous && askedEnds(previous, date)
    return {
      ends: Object.fromEntries(item.apply.map((end) => {
        const at = before?.find((entry) => entry.end === end)?.at
        return [end, { on: !before || at !== undefined, time: at ? taipeiClock(at) : scheduledTime(end, shift) }]
      })),
      reason: previous?.reason ?? "",
    }
  })
  const [values, setValues] = useState(initial)
  const [touched, setTouched] = useState<Partial<Record<"ends" | CorrectionEnd | "reason", boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const fields = useRef<HTMLDivElement>(null)
  const formError = useRef<HTMLParagraphElement>(null)
  const problems = correctionProblems(values, item, new Date())
  const shown = (key: keyof typeof problems) => (attempted || touched[key]) ? problems[key] : undefined
  const dirty = JSON.stringify(values) !== JSON.stringify(initial)
  const resolved = (end: CorrectionEnd) => {
    const value = values.ends[end]
    return value?.on && value.time ? resolveCorrectionEnd(end, value.time, shift) : null
  }

  function change(end: CorrectionEnd, next: { on: boolean } | { time: string | null }) {
    setValues((now) => ({ ...now, ends: { ...now.ends, [end]: { on: false, time: null, ...now.ends[end], ...next } } }))
    setTouched((now) => ({ ...now, ["on" in next ? "ends" : end]: true }))
    setError("")
  }

  function focusFirstProblem() {
    requestAnimationFrame(() => {
      const target = fields.current?.querySelector<HTMLElement>(
        "[data-problem] [data-slot='time-input-segment']:not([data-type='literal']), [data-problem] textarea, [data-problem] button")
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
    const asked = points.flatMap(({ key, label }) => {
      const at = resolved(key)
      return at ? [{ end: key, label, at }] : []
    })
    const body: CorrectionPost = {
      action: "correctionSubmit", date, ...(overtimeCaseId && { overtimeCaseId }), ...postedTimes(asked),
      reason: trimCorrectionReason(values.reason), ...(previous && { previousCaseId: previous.caseId }),
    }
    setSending(true)
    const result = await postCorrection(body, identity)
    setSending(false)
    if ("error" in result || !result.caseId) {
      setError("error" in result ? result.error : unavailable)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    const first = "error" in route ? undefined : route.steps.find((step) => step.action === "approve" && step.employee)
    onSent(result.caseId, `${dayLabel(date)}${overtimeCaseId ? "加班" : ""}的${endsText(asked.map(({ label }) => label))}補打卡已送出${first ? `，由 ${first.employee} 簽核` : ""}。可在「我的申請」查看進度。`)
  }

  return <>
    <DialogTitle className={draft.dialogTitle}>{previous ? "修改後重新送出" : "申請補打卡"}</DialogTitle>
    <DialogDescription render={<div />} className={styles.context}>
      <p>{itemName(item)} {shiftTimes(shift, date).join("、")}</p>
      {/* The rows below say how each end was judged; four or more of them in a line read as one long sentence. */}
      {!shift.breaks && !overtimeCaseId && <p>{judgedEnds(shift, date).join(" · ")}</p>}
    </DialogDescription>
    <form className={draft.form} method="post" action="/api/corrections" onSubmit={send} noValidate aria-busy={sending}>
      <div ref={fields} className={`${draft.fields} ${shared.fields}`} inert={sending}>
        {error && <p ref={formError} tabIndex={-1} className="notice error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />{error}</p>}
        <fieldset className={styles.ends} data-problem={shown("ends") ? "" : undefined}
          aria-describedby={shown("ends") ? `${id}-ends` : undefined}>
          <legend className="sr-only">要補打卡的上班或下班</legend>
          {points.map((entry) => {
            const { key: end, label: name, point } = entry
            const can = item.apply.includes(end)
            const checked = values.ends[end]?.on ?? false
            const problem = checked ? shown(end) : undefined
            const at = resolved(end)
            const note = at ? correctionTimeNote(at, date) : ""
            return <div key={end} className={styles.endRow} data-invalid={problem ? "" : undefined} data-problem={problem ? "" : undefined}>
              <label className={styles.check}>
                <Checkbox name={end} checked={checked} disabled={!can} aria-describedby={`${id}-${end}-judged`}
                  onCheckedChange={(next) => change(end, { on: next === true })}>
                  <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
                </Checkbox>
                <span>{name}</span>
              </label>
              <p id={`${id}-${end}-judged`} className={styles.judged}>
                {overtimeCaseId ? "目前" : "原判定"} {judgedEnd(item, point)}{!can && ` · ${endBlock(item, entry)}`}
              </p>
              {can && checked && <Field name={`${end}Time`} invalid={problem ? true : undefined} className={shared.field}>
                <div className={styles.timeLine}>
                  <TimeInput className={`${draft.note} ${styles.time}`} locale="zh-TW" hourCycle={24} required
                    aria-label={`${name}時間`} aria-describedby={note ? `${id}-${end}-note` : undefined}
                    value={values.ends[end]?.time ?? null} onValueChange={(value) => change(end, { time: value })} />
                  <span className="required-mark" aria-hidden="true">*</span>
                  {note && <span id={`${id}-${end}-note`} className={styles.dayNote}>{note}</span>}
                </div>
                {problem && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{problem}</FieldError>}
              </Field>}
            </div>
          })}
          {shown("ends") && <p id={`${id}-ends`} className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("ends")}</p>}
        </fieldset>
        <Field name="reason" invalid={shown("reason") ? true : undefined} className={shared.field}
          data-problem={shown("reason") ? "" : undefined}>
          <FieldLabel className={panel.label}>原因<span className="required-mark" aria-hidden="true">*</span></FieldLabel>
          <Textarea className={`${draft.note} ${shared.textarea}`} rows={3} required value={values.reason}
            placeholder="例如忘記打卡、卡機故障，最多 200 字" enterKeyHint="enter"
            onBlur={() => setTouched((now) => ({ ...now, reason: true }))}
            onChange={(event) => {
              const reason = event.target.value
              setValues((now) => ({ ...now, reason }))
              setError("")
              if (trimCorrectionReason(reason)) setTouched((now) => ({ ...now, reason: true }))
            }} />
          {shown("reason") && <FieldError match className={shared.error}><CircleAlert size={16} aria-hidden="true" />{shown("reason")}</FieldError>}
        </Field>
        <RoutePreview route={route} />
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

/** 資訊組 組長 王○○ → 院部 副院長 李○○（簽核或知會由前一關決定） */
function routeStepText(step: ApprovalStep) {
  const person = [(step.units ?? []).join("、"), step.title, step.employee ?? "待分派"].filter(Boolean).join(" ")
  if (step.action === "decide") return `${person}（簽核或知會由前一關決定）`
  if (step.action === "notify") return `${person}（知會）`
  if (step.action === "confirm") return `${person}（確認）`
  return person
}

export function RoutePreview({ route }: { route: CorrectionRoute | CorrectionFailure }) {
  return (
    <div className={styles.route}>
      <strong className={panel.label}>簽核路徑</strong>
      {"error" in route ? <p className={styles.warning}>{route.error}</p> : <>
        <ol className={styles.routeSteps}>{route.steps.map((step) => <li key={step.position}>{routeStepText(step)}</li>)}</ol>
        {route.blockReason && <p className={styles.warning}>{route.blockReason}</p>}
      </>}
    </div>
  )
}

/** What a correction asks for: the shift, how it was judged when sent, that day's punches, the times and the reason. */
export function CorrectionContent({ correction }: { correction: CorrectionRequestBody }) {
  const { date, shift, punches, reason } = correction
  const asked = requestedEnds(correction, date)
  return (
    <dl className={styles.facts}>
      <div><dt>班次</dt><dd>{dayLabel(date)} {shiftName(shift)} {shiftTimes(shift, date).join("、")}</dd></div>
      <div><dt>送出時判定</dt><dd><Ends texts={judgedEnds(shift, date)} separator=" · " /></dd></div>
      <div><dt>當天打卡</dt><dd>{punches.length ? punches.map((punch) => clock(punch.at, date)).join("、") : "沒有打卡"}</dd></div>
      <div><dt>申請補打卡</dt><dd><Ends texts={asked} separator="、" /></dd></div>
      <div><dt>原因</dt><dd>{reason}</dd></div>
    </dl>
  )
}

/** What a correction of overtime asks for: what the overtime came to when it was sent, that day's punches, the times and why. */
export function OvertimeCorrectionContent({ correction }: { correction: OvertimeCorrectionBody }) {
  const { overtime: { caseId, startsAt, endsAt, minutes }, result, date, punches, inAt, outAt, reason } = correction
  const item = overtimeCorrection({ caseId, date, startsAt, endsAt, result })
  return (
    <dl className={styles.facts}>
      <div><dt>加班</dt><dd>{overtimePeriod(startsAt, endsAt)}（{formatMinutes(minutes)}）</dd></div>
      <div><dt>送出時判定</dt><dd><Ends separator="、" texts={correctionPoints(item).map(({ label, point }) => `${label} ${judgedEnd(item, point)}`)} /></dd></div>
      <div><dt>送出時認列</dt><dd>{formatMinutes(result.minutes)}</dd></div>
      <div><dt>當天打卡</dt><dd>{punches.length ? punches.map((punch) => clock(punch.at, item.date)).join("、") : "沒有打卡"}</dd></div>
      <div><dt>申請補打卡</dt><dd><Ends texts={requestedEnds({ shift: item.shift, inAt, outAt }, item.date)} separator="、" /></dd></div>
      <div><dt>原因</dt><dd>{reason}</dd></div>
    </dl>
  )
}

/** The applicant's actions on a correction: withdraw it before anyone acted, or change and send again after a return. */
export function CorrectionCaseActions({ detail, current, route, resubmitBlock }: {
  detail: CorrectionCase | OvertimeCorrectionCase
  current?: CorrectionShift
  route: CorrectionRoute | CorrectionFailure
  resubmitBlock?: string
}) {
  const router = useRouter()
  const [moving, startMove] = useTransition()
  if (!detail.canWithdraw && !detail.canResubmit) return null
  return (
    <div className={styles.actions}>
      <LoadingFeedback message={moving ? "正在開啟補打卡申請…" : undefined} />
      {detail.canWithdraw && <WithdrawAction caseId={detail.caseId} onDone={() => startMove(() => router.refresh())} />}
      {detail.canResubmit && current && <CorrectionDialog item={current} route={route}
        previous={{ ...(detail.type === "punch_correction" ? detail.correction : { ...detail.correction, shift: current.shift }), caseId: detail.caseId }}
        onDone={(caseId) => startMove(() => router.push(`/corrections?case=${caseId}`))} />}
      {detail.canResubmit && !current && <>
        <Button className={buttons.basic} data-tone="primary" disabled focusableWhenDisabled aria-describedby="resubmit-block">
          <FilePen size={18} aria-hidden="true" /><span>修改後重新送出</span>
        </Button>
        <p id="resubmit-block" className={styles.note}>{resubmitBlock ?? `${detail.type === "punch_correction" ? "這天" : "這件加班"}已沒有可以補打卡的上班或下班。`}</p>
      </>}
    </div>
  )
}

function WithdrawAction({ caseId, onDone }: { caseId: string; onDone(): void }) {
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
    const result = await postCorrection({ action: "correctionWithdraw", caseId }, identity)
    setSending(false)
    if ("error" in result) {
      setError(result.error)
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <Done title="已取回補打卡申請" text="申請的上下班已重新列入需補打卡的清單，可以修改後再申請。" />
  else content = <>
    <DialogTitle className={draft.dialogTitle}>確認取回</DialogTitle>
    <DialogDescription className={draft.description}>取回後，申請的上下班會重新列入需補打卡的清單。</DialogDescription>
    <form className={draft.form} method="post" action="/api/corrections" onSubmit={send} aria-busy={sending}>
      <div className={draft.fields}>
        {error && <p ref={formError} tabIndex={-1} className="notice error" role="alert"><CircleAlert size={18} aria-hidden="true" />{error}</p>}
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
      <LoadingFeedback message={sending ? "正在取回補打卡申請…" : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <Undo2 size={18} aria-hidden="true" /><span>取回</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => safe.current}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}
