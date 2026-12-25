"use client"

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { NumberInput, NumberInputDecrement, NumberInputGroup, NumberInputIncrement } from "@ui-sdk/react/number-input"
import { Textarea } from "@ui-sdk/react/textarea"
import { CircleAlert, Minus, Plus, Save, X } from "lucide-react"
import { clock } from "../lib/attendance"
import {
  annualOpeningProblems, compOpeningProblem, employeeTime, openingNoteLimit, type CompOvertime, type EmployeeRecord, type EmployeeSaveError,
  type OpeningRequest,
} from "../lib/employee-maintenance"
import { formatLeaveDuration, formatLeaveHours, trimLeaveText } from "../lib/leave-request"
import { rosterDateLabel } from "../lib/roster-calendar"
import { NumberControl } from "./number-control"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type OpeningFormProps = {
  record: EmployeeRecord
  saving: boolean
  dismissMessage: string
  edit(): void
  dirtyChange(dirty: boolean): void
  cancel(): void
  save(request: Omit<OpeningRequest, "employeeId">): Promise<EmployeeSaveError | undefined>
}

const errorText = (text: string) => <><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span>{text}</>

/**
 * Sets an employee's opening 特休: the hours they have on the day it is set, to which later anniversaries add.
 */
export function AnnualOpeningForm(props: OpeningFormProps) {
  const annual = props.record.annualLeave
  const initial = annual.openingMinutes === null ? null : annual.openingMinutes / 60
  const [hours, setHours] = useState<number | null>(initial)
  return (
    <OpeningForm {...props} title="設定特休起始餘額" changed={hours !== initial} problem={annualOpeningProblems(hours, "").hours}
      minutes={Math.round((hours ?? 0) * 60)}
      current={annual.set && annual.openingMinutes !== null && annual.setAt
        ? `目前 ${formatLeaveHours(annual.openingMinutes)}（${employeeTime(annual.setAt)} 設定）` : "尚未設定"}
      amount={({ problem, onBlur, onChange }) => (
        <Field name="hours" invalid={problem ? true : undefined} className={styles.formField}>
          <FieldLabel className={`${panel.label} ${styles.fieldLabel}`}>
            起始餘額（小時）<span className="required-mark" aria-hidden="true">*</span>
          </FieldLabel>
          <Amount name="hours" value={hours} max={2400} step={0.5} largeStep={8} unit="小時" placeholder="輸入今天的特休餘額，例如 16.5"
            autoFocus onBlur={onBlur} onChange={(value) => { setHours(value); onChange() }} />
          {problem && <FieldError match className={styles.fieldError}>{errorText(problem)}</FieldError>}
        </Field>
      )} />
  )
}

/**
 * Sets an employee's opening 補休 in hours and minutes: what they had left outside the system. The overtime asked for in
 * the system is listed, because its hours are added by themselves and must not be counted twice.
 */
export function CompOpeningForm(props: OpeningFormProps) {
  const comp = props.record.compLeave
  const [initialHours, initialMinutes] = comp.set ? [Math.floor(comp.openingMinutes / 60), comp.openingMinutes % 60] : [null, null]
  const [hours, setHours] = useState<number | null>(initialHours)
  const [minutes, setMinutes] = useState<number | null>(initialMinutes)
  const id = useId()
  return (
    <OpeningForm {...props} title="設定補休起始餘額" changed={hours !== initialHours || minutes !== initialMinutes}
      problem={compOpeningProblem(hours, minutes)} minutes={(hours ?? 0) * 60 + (minutes ?? 0)}
      current={!comp.set ? "尚未設定" : `目前 ${formatLeaveDuration(comp.openingMinutes)}${comp.isTest ? "（測試值）"
        : comp.setAt ? `（${employeeTime(comp.setAt)} 設定）` : ""}`}
      lead={comp.overtime.length > 0 && <CreditedOvertime overtime={comp.overtime} />}
      amount={({ problem, onBlur, onChange }) => (
        <div role="group" aria-labelledby={`${id}-label`} aria-describedby={problem ? `${id}-error` : undefined}
          className={styles.formField} data-invalid={problem ? "" : undefined}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onBlur() }}>
          <span id={`${id}-label`} className={`${panel.label} ${styles.fieldLabel}`}>
            起始餘額<span className="required-mark" aria-hidden="true">*</span>
          </span>
          <div className={styles.amounts}>
            <Field name="hours" invalid={problem ? true : undefined} className={styles.amount}>
              <Amount name="hours" value={hours} max={2400} step={1} largeStep={8} unit="小時" placeholder="0" autoFocus={!comp.overtime.length}
                onChange={(value) => { setHours(value); onChange() }} />
              <FieldLabel>小時</FieldLabel>
            </Field>
            <Field name="minutes" invalid={problem ? true : undefined} className={styles.amount}>
              <Amount name="minutes" value={minutes} max={55} step={5} largeStep={30} unit="分" placeholder="0"
                onChange={(value) => { setMinutes(value); onChange() }} />
              <FieldLabel>分</FieldLabel>
            </Field>
          </div>
          {problem && <p id={`${id}-error`} className={styles.fieldError}>{errorText(problem)}</p>}
        </div>
      )} />
  )
}

function CreditedOvertime({ overtime }: { overtime: CompOvertime[] }) {
  const id = useId()
  const total = overtime.reduce((sum, item) => sum + (item.minutes ?? 0), 0)
  const section = useRef<HTMLElement>(null)
  // The form opens here: focus on the hours would scroll this out of sight on a phone.
  useEffect(() => section.current?.focus({ preventScroll: true }), [])
  return (
    <section ref={section} tabIndex={-1} className={styles.credited} aria-labelledby={id}>
      <h3 id={id}>已在系統申請的補休加班，共 {formatLeaveDuration(total)}</h3>
      <p>這些時數由系統累計，請不要算進起始餘額。</p>
      <ul>
        {overtime.map((item) => <li key={item.caseId}>
          <span>{rosterDateLabel(item.date)}{clock(item.startsAt, item.date)}–{clock(item.endsAt, item.date)}</span>
          <span>{item.minutes === null ? "簽核中" : formatLeaveDuration(item.minutes)}</span>
        </li>)}
      </ul>
    </section>
  )
}

/** A number with 48px step buttons on either side. */
function Amount({ name, value, max, step, largeStep, unit, placeholder, autoFocus, onBlur, onChange }: {
  name: string
  value: number | null
  max: number
  step: number
  largeStep: number
  unit: string
  placeholder: string
  autoFocus?: boolean
  onBlur?(): void
  onChange(value: number | null): void
}) {
  return (
    <NumberInput className={styles.hours} name={name} locale="zh-TW" value={value} min={0} max={max} step={step} largeStep={largeStep}
      format={{ maximumFractionDigits: 2 }} required onValueChange={onChange}>
      <NumberInputGroup className={styles.hoursGroup}>
        <NumberInputDecrement className={styles.hoursStep} aria-label={`減少 ${step} ${unit}`}>
          <Minus size={18} aria-hidden="true" />
        </NumberInputDecrement>
        <NumberControl className={`${draft.note} ${styles.hoursInput}`} placeholder={placeholder} autoFocus={autoFocus} onBlur={onBlur} />
        <NumberInputIncrement className={styles.hoursStep} aria-label={`增加 ${step} ${unit}`}>
          <Plus size={18} aria-hidden="true" />
        </NumberInputIncrement>
      </NumberInputGroup>
    </NumberInput>
  )
}

/**
 * An opening balance and a note. It takes the dialog's place like the employee form, with the same cancel and save
 * actions; amount draws the fields of the balance, whose problem waits until they have been left or the form sent.
 */
function OpeningForm({ record, saving, dismissMessage, edit, dirtyChange, cancel, save, title, current, lead, changed, problem, minutes, amount }:
OpeningFormProps & {
  title: string
  /** The balance set now. */
  current: string
  lead?: ReactNode
  /** Whether the balance differs from the one set now. */
  changed: boolean
  problem?: string
  minutes: number
  amount(field: { problem?: string; onBlur(): void; onChange(): void }): ReactNode
}) {
  const [note, setNote] = useState("")
  const [left, setLeft] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  // A note that runs too long says so at once.
  const noteProblem = annualOpeningProblems(0, note).note
  const dirty = changed || note !== ""

  useEffect(() => dirtyChange(dirty), [dirty, dirtyChange])

  function onChange() {
    edit()
    setError("")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setLeft(true)
    setError("")
    if (problem || noteProblem) {
      event.currentTarget.querySelector<HTMLElement>(problem ? '[data-slot="number-input-control"]' : "textarea")?.focus()
      return
    }
    const text = trimLeaveText(note)
    const failure = await save({ minutes, ...(text && { note: text }) })
    if (!failure) return
    setError(failure.error)
    requestAnimationFrame(() => formError.current?.focus())
  }

  return (
    <form className={`${styles.detail} ${styles.form}`} onSubmit={submit} noValidate aria-busy={saving}>
      <DialogTitle className={`${draft.dialogTitle} ${styles.formTitle}`}>{title}</DialogTitle>
      <DialogDescription className={styles.headMeta}>
        <span>{record.name}</span>
        <span className={shared.number}>{record.employeeNo}</span>
        <span className={styles.muted}>{current}</span>
      </DialogDescription>

      <div className={`${styles.formBody} ${styles.annualForm}`} inert={saving}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" className={styles.error} text={error} />}
        {lead}
        {amount({ problem: left ? problem : undefined, onBlur: () => setLeft(true), onChange })}
        <Field name="note" invalid={noteProblem ? true : undefined} className={styles.formField}>
          <FieldLabel className={`${panel.label} ${styles.fieldLabel}`}>備註</FieldLabel>
          <Textarea className={`${draft.note} ${styles.textarea}`} rows={2} autoResize value={note}
            placeholder={`例如餘額的來源，最多 ${openingNoteLimit} 字`}
            onValueChange={(value) => { setNote(value); onChange() }} />
          {noteProblem && <FieldError match className={styles.fieldError}>{errorText(noteProblem)}</FieldError>}
        </Field>
      </div>

      <div className={`${styles.detailFoot} ${styles.formFoot}`}>
        {dismissMessage && <Notice tone="error" role="alert" className={styles.dismiss} text={dismissMessage} />}
        <Button type="button" className={buttons.basic} data-tone="neutral" disabled={saving} focusableWhenDisabled onClick={cancel}>
          <X size={18} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </Button>
        <Button className={buttons.basic} data-tone="primary" type="submit" disabled={saving} focusableWhenDisabled>
          <Save size={18} aria-hidden="true" /><span>儲存</span>
        </Button>
      </div>
    </form>
  )
}
