"use client"

import { Fragment, useId, useRef, useState, type FormEvent } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { DialogClose } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { ArrowRight, Check, CircleAlert, Plus, RotateCcw, Save, Trash2, X } from "lucide-react"
import { formatLeaveHours } from "../lib/leave-request"
import {
  durationLabel, presetSegments, rangeLabel, rosterAllowanceNote, rosterEntrySummary, rosterHours, rosterShiftChoices,
  rosterShiftTitle, segmentRanges,
} from "../lib/roster-calendar"
import { annualDayOff, annualDays, annualPlanProblem, plainDayOff, type AnnualRoom } from "../lib/roster-days-off"
import { rosterNoteLimit, rosterSegmentIssue, type RosterEntry, type RosterSegment, type RosterShiftType } from "../lib/roster-draft"
import { TimeFields } from "./shift-segment-fields"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-draft.module.css"

gsap.registerPlugin(useGSAP)

const blankSegment: RosterSegment = { start: "", end: "", startNextDay: false, endNextDay: false }
const areas = [{ kind: "off", title: "預排假" }, { kind: "work", title: "預排班" }] as const

/** What scrolls the form: its fields, or the whole dialog once enlarged text leaves them no room. */
const scroller = (fields: HTMLElement) =>
  getComputedStyle(fields).overflowY === "visible" ? fields.closest(`.${styles.dialogStack}`) ?? fields : fields

/** Days off the month has, counted as 全院行事曆 does, and how many the person has planned as 一般休假. */
export type DaysOffCount = { allowed?: number; planned: number }
/** The person's 特休 for the dates being saved. */
export type AnnualChoice = { set: false } | ({ set: true; dates: number } & AnnualRoom)

export function ShiftForm({ initial, shifts, saving, dirty, batch, clearOnly, date, canContinue, daysOff, annual, markDirty, save,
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
  annual(overwrite: boolean): AnnualChoice | undefined
  markDirty(): void
  save(entry: RosterEntry | null, next: boolean, overwrite: boolean): Promise<string | undefined>
  dismissMessage: string
}) {
  const original = clearOnly ? undefined : initial
  // 預排假 or 預排班; the list of the other one stays out of use until it is chosen.
  const [area, setArea] = useState(original?.kind ?? null)
  const [code, setCode] = useState(original?.code ?? null)
  const [segments, setSegments] = useState(() => (initial?.segments ?? []).map((segment, key) => ({ key, ...segment })))
  const [note, setNote] = useState(initial?.note ?? "")
  const [overwrite, setOverwrite] = useState(false)
  const [error, setError] = useState("")
  const [missing, setMissing] = useState("")
  const [validationAttempt, setValidationAttempt] = useState(0)
  const fields = useRef<HTMLDivElement>(null)
  const errorId = useId()
  const timeErrorId = useId()
  const missingId = useId()
  const choices = rosterShiftChoices(shifts, initial)
  const selected = choices.find((shift) => shift.code === code)
  const quota = annual(overwrite)
  const annualIssue = selected?.code === annualDayOff && quota?.set ? annualPlanProblem(quota, quota.dates) : undefined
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

  function updateForm() {
    markDirty()
    setError("")
  }

  function chooseArea(kind: RosterEntry["kind"], on: boolean) {
    updateForm()
    setMissing("")
    setValidationAttempt(0)
    setArea(on ? kind : null)
    setCode(null)
    setSegments([])
  }

  function chooseShift(shift: RosterShiftType, on: boolean) {
    setCode(on ? shift.code : null)
    if (on) return applyDefaults(shift)
    updateForm()
    setSegments([])
  }

  function applyDefaults(shift: RosterShiftType) {
    updateForm()
    setMissing("")
    setValidationAttempt(0)
    const defaults = presetSegments(shift)
    setSegments((defaults.length || shift.kind === "off" ? defaults : [blankSegment])
      .map((segment, key) => ({ key, ...segment })))
  }

  /** 特休假 cannot be chosen without 8 hours free; dates that hold it already keep it. */
  const outOfReach = (shift: RosterShiftType) => shift.code === annualDayOff && quota !== undefined &&
    (quota.set ? !annualDays(quota.minutes) && !quota.kept : initial?.code !== annualDayOff)

  function choiceDetail(shift: RosterShiftType) {
    if (shift.kind === "work") {
      return shift.defaults.length ? `${shift.defaults.map(rangeLabel).join("、")}（${durationLabel(rosterHours(shift.defaults).work)}）` : ""
    }
    if (shift.code === plainDayOff) {
      return `${daysOff.allowed === undefined ? "" : `本月可休 ${daysOff.allowed} 天・`}已排 ${daysOff.planned} 天`
    }
    if (shift.code !== annualDayOff || !quota) return ""
    if (!quota.set) return "尚未設定"
    const days = annualDays(quota.minutes)
    return `可用 ${formatLeaveHours(quota.minutes)}${days ? `（${days} 天）` : ""}`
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
      setMissing(area === "off" ? "請選擇休假類別。" : area === "work" ? "請選擇班別。" : "請先選擇預排假或預排班。")
      event.currentTarget.querySelector<HTMLElement>(`[data-choices="${area ?? "area"}"] [role="checkbox"]`)?.focus()
      return
    }
    if (annualIssue) {
      event.currentTarget.querySelector<HTMLElement>("[data-annual-issue]")?.focus()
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

  return (
    <form className={styles.form} method="post" action="/api/roster/draft" onSubmit={submit} noValidate aria-busy={saving}>
      <div className={styles.fields} ref={fields} inert={saving}>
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
        {clearOnly ? <p className={styles.shiftHelp}>這天已核准長假，只能清除班次，不能改排。</p> : <>
          <div className={styles.shiftChoices} role="group" aria-label="預排類別" data-choices="area"
            aria-describedby={missing && !area ? missingId : undefined}>
            {areas.map(({ kind, title }) =>
              <ShiftChoice key={kind} title={title} checked={area === kind} change={(on) => chooseArea(kind, on)} />)}
          </div>
          {missing && <p id={missingId} className={styles.timeError} role="alert">
            <CircleAlert size={18} aria-hidden="true" />{missing}</p>}
          {areas.map(({ kind, title }) => <Fragment key={kind}>
            <fieldset className={`${styles.shiftArea} ${styles.shiftChoices}`} data-choices={kind} disabled={area !== kind}
              aria-label={title} aria-describedby={missing && area === kind ? missingId : undefined}>
              {choices.filter((shift) => shift.kind === kind).map((shift) =>
                <ShiftChoice key={shift.id} title={rosterShiftTitle(shift) + (shift.selectable ? "" : "（原班別）")}
                  detail={choiceDetail(shift)} checked={shift.code === code} disabled={outOfReach(shift)}
                  change={(on) => chooseShift(shift, on)} />)}
            </fieldset>
            {kind === "off" && annualIssue && <p className={styles.timeError} role="alert" tabIndex={-1} data-annual-issue>
              <CircleAlert size={18} aria-hidden="true" />{annualIssue}</p>}
          </Fragment>)}
        </>}
        {selected?.note && <p className={styles.shiftHelp}>{selected.note}</p>}
        {selected?.kind === "work" && (
          <>
            <div className={styles.shiftMetrics}>
              <div className={styles.savedShift}>
                <strong>工作時數</strong>
                <output aria-label="工作時數">{totals ? durationLabel(totals.work) : "—"}</output>
              </div>
              <div className={styles.savedShift}>
                <strong>加給時數</strong>
                <output aria-label="加給時數">{totals ? durationLabel(totals.allowance) : "—"}</output>
              </div>
            </div>
            <p className={styles.shiftHelp}>{rosterAllowanceNote}</p>
            {selected.departmentId === null && selected.code === "B" && <p className={styles.shiftHelp} aria-live="polite">
              兩頭班每段起訖各打卡一次{totals ? "，目前共 " + segments.length * 2 + " 次。" : "。"}
            </p>}
            <div className={styles.shiftTiming} data-time-invalid={timeConflict || undefined}>
              <div className={styles.shiftTimingHeader}>
                <h3 className={styles.sectionHeading}>排定時段</h3>
                {selected.defaults.length > 0 && <Button type="button" className={timingButtonClass}
                  data-tone={batch ? "neutral" : undefined} onClick={() => applyDefaults(selected)}>
                  {batch && <RotateCcw size={17} aria-hidden="true" />}<span>套用班別預設</span>
                </Button>}
              </div>
              <p className={styles.shiftHelp}>24 小時制，分鐘以 10 分鐘為單位。</p>
              {firstInvalid === undefined && timingAlert}
              {segments.map((segment, index) => {
                const invalid = highlighted?.invalid.has(index)
                const description = invalid ? timeErrorId : undefined
                return (
                  <Fragment key={segment.key}>
                    {index === firstInvalid && timingAlert}
                    <fieldset className={styles.segment} data-time-invalid={invalid || undefined}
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
              <Button type="button" className={styles.timingAction} onClick={() => {
                updateForm()
                setSegments((items) => [...items, { key: items[items.length - 1].key + 1, ...blankSegment }])
              }}><Plus size={18} aria-hidden="true" />新增時段</Button>
            </div>
          </>
        )}
        {!clearOnly && (
          <Field>
            <FieldLabel className={panel.label}>備註（選填）</FieldLabel>
            <Input className={styles.note} type="text" name="note" value={note} maxLength={rosterNoteLimit}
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

/** One line of the lists, pressed anywhere to choose it; the lists allow one choice, and pressing it again clears it. */
function ShiftChoice({ title, detail, checked, disabled = false, change }: {
  title: string
  detail?: string
  checked: boolean
  disabled?: boolean
  change(checked: boolean): void
}) {
  return (
    <label className={styles.shiftChoice} data-checked={checked || undefined} data-disabled={disabled || undefined}>
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={(value) => change(value === true)}>
        <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
      </Checkbox>
      <span><strong>{title}</strong>{detail && <span>{detail}</span>}</span>
    </label>
  )
}
