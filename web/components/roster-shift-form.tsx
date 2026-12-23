"use client"

import { Fragment, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { DialogClose } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio"
import { Textarea } from "@ui-sdk/react/textarea"
import {
  ArrowRight, BriefcaseBusiness, Check, CircleAlert, Clock, Info, NotebookPen, Plus, RotateCcw, Save, Sun, Trash2, X,
} from "lucide-react"
import { formatLeaveDuration, formatLeaveHours } from "../lib/leave-request"
import {
  durationLabel, presetSegments, rangeLabel, rosterAllowanceNote, rosterEntrySummary, rosterHours, rosterShiftChoices,
  segmentGap, segmentRanges,
} from "../lib/roster-calendar"
import { isLeaveDayOff, leavePlanProblem, plainDayOff, wholeDays, type LeaveDayOff, type LeaveRoom } from "../lib/roster-days-off"
import { rosterNoteLimit, rosterSegmentIssue, type RosterEntry, type RosterSegment, type RosterShiftType } from "../lib/roster-draft"
import { TimeFields } from "./shift-segment-fields"
import buttons from "./action-button.module.css"
import styles from "./roster-draft.module.css"
import dialog from "./shift-dialog.module.css"

gsap.registerPlugin(useGSAP)

const blankSegment: RosterSegment = { start: "", end: "", startNextDay: false, endNextDay: false }
const areas = [
  { kind: "off", title: "預排假", list: "休假種類", Icon: Sun },
  { kind: "work", title: "預排班", list: "班別種類", Icon: BriefcaseBusiness },
] as const

/** What scrolls the form: its fields, or the whole dialog once enlarged text leaves them no room. */
const scroller = (fields: HTMLElement) =>
  getComputedStyle(fields).overflowY === "visible" ? fields.closest(`.${styles.dialogStack}`) ?? fields : fields

/** Days off the month has, counted as 全院行事曆 does, and how many the person has planned as 一般休假. */
export type DaysOffCount = { allowed?: number; planned: number }
/** The person's 特休 or 補休 for the dates being saved. */
export type LeaveChoice = { set: false } | ({ set: true; dates: number } & LeaveRoom)

export function ShiftForm({ initial, shifts, saving, dirty, batch, clearOnly, date, canContinue, daysOff, leave, markDirty, save,
  dismissMessage }: {
  initial?: RosterEntry
  shifts: RosterShiftType[]
  saving: boolean
  dirty: boolean
  batch: boolean
  /** The day is on approved 長假: its shift can only be cleared. */
  clearOnly: boolean
  date?: string
  canContinue: boolean
  daysOff: DaysOffCount
  /** By whether dates planned already are replaced; undefined while the balance is not known, and then only saving checks it. */
  leave(code: LeaveDayOff, overwrite: boolean): LeaveChoice | undefined
  markDirty(): void
  save(entry: RosterEntry | null, next: boolean, overwrite: boolean): Promise<string | undefined>
  dismissMessage: string
}) {
  const original = clearOnly ? undefined : initial
  // 預排假 or 預排班: both lists show, out of use, until one is chosen, and then only its own list stays.
  const [area, setArea] = useState(original?.kind ?? null)
  const [code, setCode] = useState(original?.code ?? null)
  const [segments, setSegments] = useState(() => (initial?.segments ?? []).map((segment, key) => ({ key, ...segment })))
  const [note, setNote] = useState(initial?.note ?? "")
  const [overwrite, setOverwrite] = useState(false)
  const [error, setError] = useState("")
  const [missing, setMissing] = useState("")
  const [validationAttempt, setValidationAttempt] = useState(0)
  const fields = useRef<HTMLDivElement>(null)
  const shownArea = useRef(area)
  const errorId = useId()
  const timeErrorId = useId()
  const missingId = useId()
  const listId = useId()
  const choices = rosterShiftChoices(shifts, initial)
  const selected = choices.find((shift) => shift.code === code)
  /** The hours a day off is taken from; nothing for 一般休假 and work shifts. */
  const quotaOf = (shift?: RosterShiftType) => shift?.kind === "off" && isLeaveDayOff(shift.code) ? leave(shift.code, overwrite) : undefined
  const quota = quotaOf(selected)
  const leaveIssue = selected && isLeaveDayOff(selected.code) && quota?.set ? leavePlanProblem(selected.code, quota, quota.dates) : undefined
  const timeIssue = selected?.kind === "work" ? rosterSegmentIssue(segments) : undefined
  const highlighted = validationAttempt ? timeIssue : undefined
  const firstInvalid = highlighted?.invalid.size ? Math.min(...highlighted.invalid) : undefined
  const timeConflict = error.startsWith("時段與 ")
  const timeError = highlighted?.message ?? (timeConflict ? error : undefined)
  const totals = selected?.kind === "work" && !timeIssue
    ? rosterHours(segmentRanges(segments)) : undefined

  useGSAP(() => {
    const body = fields.current
    const message = body?.querySelector<HTMLElement>("[data-time-error]")
    if (!body || !message) return
    const view = scroller(body)
    view.scrollTop += message.getBoundingClientRect().top - view.getBoundingClientRect().top - 4
    message.focus({ preventScroll: true })
    const media = gsap.matchMedia(body)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-time-invalid]", { scale: 0.985, duration: 0.32, ease: "power2.out", clearProps: "transform" })
    })
    return () => media.revert()
  }, { scope: fields, dependencies: [validationAttempt], revertOnUpdate: true })

  useGSAP(() => {
    const body = fields.current
    const before = shownArea.current
    shownArea.current = area
    if (!body || !area || before === area) return
    const media = gsap.matchMedia(body)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (before) {
        gsap.from(`[data-list="${area}"]`, { autoAlpha: 0, y: 8, duration: 0.22, ease: "power2.out", clearProps: "all" })
        return
      }
      // The list not chosen is hidden already; it is shown once more to fold away together with the space below it.
      const leaving = body.querySelector<HTMLElement>(`[data-list="${area === "off" ? "work" : "off"}"]`)
      if (!leaving) return
      gsap.set(leaving, { display: "block", overflow: "hidden" })
      gsap.fromTo(leaving, { height: leaving.offsetHeight, autoAlpha: 1, marginBottom: 0 }, {
        height: 0, autoAlpha: 0, marginBottom: -parseFloat(getComputedStyle(body).rowGap) || 0,
        duration: 0.24, ease: "power2.inOut", clearProps: "all",
      })
    })
    return () => media.revert()
  }, { scope: fields, dependencies: [area], revertOnUpdate: true })

  function updateForm() {
    markDirty()
    setError("")
  }

  function chooseArea(kind: string | null) {
    if (kind !== "off" && kind !== "work") return
    updateForm()
    setMissing("")
    setValidationAttempt(0)
    setArea(kind)
    setCode(null)
    setSegments([])
  }

  function chooseShift(next: string | null) {
    const shift = choices.find((choice) => choice.code === next)
    if (!shift) return
    setCode(shift.code)
    applyDefaults(shift)
  }

  function applyDefaults(shift: RosterShiftType) {
    updateForm()
    setMissing("")
    setValidationAttempt(0)
    const defaults = presetSegments(shift)
    setSegments((defaults.length || shift.kind === "off" ? defaults : [blankSegment])
      .map((segment, key) => ({ key, ...segment })))
  }

  /** 特休假 and 補休假 cannot be chosen without 8 hours free; dates that hold it already keep it. */
  function outOfReach(shift: RosterShiftType) {
    const quota = quotaOf(shift)
    return quota !== undefined && (quota.set ? !wholeDays(quota.minutes) && !quota.kept : initial?.code !== shift.code)
  }

  function choiceDetail(shift: RosterShiftType) {
    if (shift.kind === "work") {
      return shift.defaults.length ? `${shift.defaults.map(rangeLabel).join("、")}（${durationLabel(rosterHours(shift.defaults).work).replaceAll(" ", "\u00a0")}）` : ""
    }
    if (shift.code === plainDayOff) {
      return `${daysOff.allowed === undefined ? "" : `本月可休 ${daysOff.allowed} 天・`}已排 ${daysOff.planned} 天`
    }
    const quota = quotaOf(shift)
    if (!quota) return ""
    if (!quota.set) return "尚未設定"
    const days = wholeDays(quota.minutes)
    return `可用 ${(shift.code === "CL" ? formatLeaveDuration : formatLeaveHours)(quota.minutes)}${days ? `（${days} 天）` : ""}`
  }

  function changeSegment(key: number, value: Partial<RosterSegment>) {
    updateForm()
    setSegments((items) => items.map((item) => item.key === key ? { ...item, ...value } : item))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!selected) {
      setError("")
      setMissing(area === "off" ? "請選擇休假種類。" : area === "work" ? "請選擇班別種類。" : "請先選擇預排假或預排班。")
      event.currentTarget.querySelector<HTMLElement>(`[data-choices="${area ?? "area"}"] [role="radio"]:not(:disabled)`)?.focus()
      return
    }
    if (leaveIssue) {
      event.currentTarget.querySelector<HTMLElement>("[data-leave-issue]")?.focus()
      return
    }
    if (timeIssue) {
      setError("")
      setValidationAttempt((attempt) => attempt + 1)
      return
    }
    const values = segments.map(({ start, end, startNextDay, endNextDay }) => ({ start, end, startNextDay, endNextDay }))
    const details = { code: selected.code, shiftId: selected.id, note: note.trim() || null }
    const entry: RosterEntry = selected.kind === "off"
      ? { ...details, kind: "off", segments: [] }
      : { ...details, kind: "work", segments: values }
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    setError("")
    const problem = await save(entry, submitter?.getAttribute("value") === "next", overwrite)
    if (problem) {
      setError(problem)
      setValidationAttempt((attempt) => attempt + 1)
    }
  }

  const timingButtonClass = batch ? `${styles.timingAction} ${buttons.basic}` : styles.timingAction
  const timingAlert = timeError && <p id={timeErrorId} className={styles.timeError}
    role="alert" tabIndex={-1} data-time-error><CircleAlert size={18} aria-hidden="true" />{timeError}</p>
  const missingAlert = missing && <p id={missingId} className={styles.timeError} role="alert">
    <CircleAlert size={18} aria-hidden="true" />{missing}</p>

  return (
    <form className={styles.form} method="post" action="/api/roster/draft" onSubmit={submit} noValidate aria-busy={saving}>
      <div className={`${styles.fields} ${dialog.fields}`} ref={fields} inert={saving}>
        {initial && (
          <div className={styles.savedShift + " " + styles.currentShift}>
            <div>
              <strong>目前班次</strong>
              <p>{rosterEntrySummary(initial, shifts)}</p>
            </div>
            <Button type="button" className={styles.clearShift} disabled={saving} onClick={async () => {
              setError("")
              const problem = await save(null, false, false)
              if (problem) setError(problem)
            }}>清為未排</Button>
          </div>
        )}
        {clearOnly ? <Tip tone="notice">這天已核准長假，只能清除班次，不能改排。</Tip> : <>
          <RadioGroup className={dialog.areas} data-choices="area" value={area} onValueChange={chooseArea}
            aria-label="預排類別" aria-describedby={missing && !area ? `${missingId} ${listId}-help` : `${listId}-help`}>
            {areas.map(({ kind, title, Icon }) => <label key={kind} className={dialog.area} data-kind={kind}>
              <Radio value={kind}><RadioIndicator /></Radio>
              <span className={dialog.areaIcon} aria-hidden="true"><Icon size={22} /></span>
              <span>{title}</span>
            </label>)}
          </RadioGroup>
          {!area && missingAlert}
          <Tip id={`${listId}-help`}>排假、排班擇一安排即可，視所屬單位的安排方式而定</Tip>
          {areas.map(({ kind, list }) => {
            const away = area !== null && area !== kind
            return <section key={kind} className={dialog.panel} data-kind={kind} data-list={kind} data-idle={!area || undefined}
              hidden={away} inert={away}>
              <h3 id={`${listId}-${kind}`} className={dialog.panelTitle}>{list}</h3>
              <div className={dialog.panelBody}>
                {area === kind && missingAlert}
                <RadioGroup className={dialog.choices} data-choices={kind} value={area === kind ? code : null} disabled={area !== kind}
                  onValueChange={chooseShift} aria-labelledby={`${listId}-${kind}`}
                  aria-describedby={missing && area === kind ? missingId : undefined}>
                  {choices.filter((shift) => shift.kind === kind).map((shift) => {
                    const detail = choiceDetail(shift)
                    const coded = kind === "work" && !shift.legacy
                    // Most unit shifts are named by their code, as 「A班」 or 「D8」, which the badge shows already.
                    const title = (coded && shift.name.replace(/\s*班$/, "") === shift.code ? "" : shift.name) +
                      (shift.selectable ? "" : "（原班別）")
                    return <label key={shift.id} className={dialog.choice}>
                      <Radio value={shift.code} disabled={outOfReach(shift)}><RadioIndicator /></Radio>
                      {coded && <span className={dialog.code}>{shift.code}</span>}
                      <span className={dialog.choiceText}>
                        {title && <strong>{title}</strong>}
                        {detail && <span>{detail}</span>}
                      </span>
                    </label>
                  })}
                </RadioGroup>
                {kind === "off" && leaveIssue && <p className={styles.timeError} role="alert" tabIndex={-1} data-leave-issue>
                  <CircleAlert size={18} aria-hidden="true" />{leaveIssue}</p>}
              </div>
            </section>
          })}
        </>}
        {selected?.note && <Tip>{selected.note}</Tip>}
        {selected?.kind === "work" && (
          <>
            <div className={dialog.metrics}>
              <div>
                <span>工作時數</span>
                <output aria-label="工作時數">{totals ? durationLabel(totals.work) : "—"}</output>
              </div>
              <div>
                <span>加給時數</span>
                <output aria-label="加給時數">{totals ? durationLabel(totals.allowance) : "—"}</output>
              </div>
              <p>{rosterAllowanceNote}</p>
            </div>
            <section className={dialog.panel} data-kind="work" data-time-invalid={timeConflict || undefined}
              aria-labelledby={`${listId}-timing`}>
              <div className={dialog.panelTitle}>
                <h3 id={`${listId}-timing`}>排定時段</h3>
                {selected.defaults.length > 0 && <Button type="button" className={timingButtonClass}
                  data-tone={batch ? "neutral" : undefined} onClick={() => applyDefaults(selected)}>
                  {batch && <RotateCcw size={17} aria-hidden="true" />}<span>套用班別預設</span>
                </Button>}
              </div>
              <div className={dialog.panelBody}>
                <p className={styles.shiftHelp}>24 小時制，分鐘以 10 分鐘為單位。</p>
                {firstInvalid === undefined && timingAlert}
                {segments.map((segment, index) => {
                  const invalid = highlighted?.invalid.has(index)
                  const description = invalid ? timeErrorId : undefined
                  const gap = timeIssue ? undefined : segmentGap(segments, index)
                  return (
                    <Fragment key={segment.key}>
                      {index === firstInvalid && timingAlert}
                      {gap && <p className={dialog.gap} data-punch={gap.punch || undefined}>{gap.text}</p>}
                      <fieldset className={`${styles.segment} ${dialog.segment}`} data-time-invalid={invalid || undefined}
                        aria-describedby={description}>
                        <legend>第 {index + 1} 段</legend>
                        <TimeFields kind="start" index={index} date={date} segment={segment}
                          issueId={description} change={(value) => changeSegment(segment.key, value)} />
                        <TimeFields kind="end" index={index} date={date} segment={segment}
                          issueId={description} change={(value) => changeSegment(segment.key, value)} />
                        {segments.length > 1 && <Button type="button" className={timingButtonClass} data-tone={batch ? "danger" : undefined} onClick={() => {
                          updateForm()
                          setSegments((items) => items.filter((item) => item.key !== segment.key))
                        }}>{batch && <Trash2 size={17} aria-hidden="true" />}<span>移除第 {index + 1} 段</span></Button>}
                      </fieldset>
                    </Fragment>
                  )
                })}
                <Tip tone="notice" id={`${listId}-gap`}>若新增時段的開始時間跟上一時段的結束時間相隔 3 小時以上，就必須打卡</Tip>
                <Button type="button" className={`${styles.timingAction} ${dialog.add}`} aria-describedby={`${listId}-gap`} onClick={() => {
                  updateForm()
                  setSegments((items) => [...items, { key: items[items.length - 1].key + 1, ...blankSegment }])
                }}><Plus size={18} aria-hidden="true" />新增時段</Button>
              </div>
            </section>
          </>
        )}
        {!clearOnly && (
          <Field className={dialog.note}>
            <div className={dialog.noteTitle}>
              <NotebookPen size={20} aria-hidden="true" /><FieldLabel>備註</FieldLabel>
              <span aria-hidden="true">{Array.from(note).length}/{rosterNoteLimit}</span>
            </div>
            <Textarea className={`${styles.note} ${dialog.noteText}`} name="note" value={note} rows={2} autoResize
              maxLength={rosterNoteLimit} placeholder={`選填，例如支援其他單位、指定區域，最多 ${rosterNoteLimit} 字`}
              onChange={(event) => { updateForm(); setNote(event.target.value) }} />
          </Field>
        )}
        {batch && <Field className={styles.nextDay}>
          <Checkbox name="overwrite" checked={overwrite}
            onCheckedChange={(checked) => {
              updateForm()
              setOverwrite(checked === true)
            }}>
            <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
          </Checkbox>
          <FieldLabel>覆蓋已排的日期</FieldLabel>
        </Field>}
        {((error && !timeConflict) || dismissMessage) && <p id={errorId} className="notice error" role="alert"
          ref={(node) => {
            const view = node?.parentElement && scroller(node.parentElement)
            if (view) view.scrollTop = view.scrollHeight
          }}>{(!timeConflict && error) || dismissMessage}</p>}
      </div>
      <div className={styles.actionRow + " " + styles.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={batch ? buttons.basic : undefined} data-tone="neutral" disabled={saving}>
          <X size={17} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        {!clearOnly && <Button className={batch ? buttons.basic : undefined} data-tone="primary" type="submit" value="save" disabled={saving} focusableWhenDisabled>
          <Save size={17} aria-hidden="true" /><span>儲存班次</span>
        </Button>}
        {!clearOnly && canContinue && <Button data-tone="next" type="submit" value="next" disabled={saving} focusableWhenDisabled>
          <ArrowRight size={17} aria-hidden="true" /><span>儲存並編下一日</span>
        </Button>}
      </div>
    </form>
  )
}

/** What a part of the form asks people to know before they fill it in; amber where it asks something of them. */
function Tip({ id, tone, children }: { id?: string; tone?: "notice"; children: ReactNode }) {
  const Icon = tone ? Clock : Info
  return <p id={id} className={dialog.tip} data-tone={tone}><Icon size={20} aria-hidden="true" /><span>{children}</span></p>
}
