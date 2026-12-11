"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { Button } from "@ui-sdk/react/button"
import { DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field"
import { NumberInput, NumberInputControl, NumberInputDecrement, NumberInputGroup, NumberInputIncrement } from "@ui-sdk/react/number-input"
import { Textarea } from "@ui-sdk/react/textarea"
import { CircleAlert, Minus, Plus, Save, X } from "lucide-react"
import { annualNoteLimit, annualOpeningProblems, employeeTime, type EmployeeRecord, type EmployeeSaveError } from "../lib/employee-maintenance"
import { formatLeaveHours, trimLeaveText } from "../lib/leave-request"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

type Part = "hours" | "note"

/**
 * Sets an employee's opening 特休: the hours they have on the day it is set, to which later anniversaries add. It
 * takes the dialog's place like the employee form, with the same cancel and save actions.
 */
export function AnnualOpeningForm({ record, saving, dismissMessage, edit, dirtyChange, cancel, save }: {
  record: EmployeeRecord
  saving: boolean
  dismissMessage: string
  edit(): void
  dirtyChange(dirty: boolean): void
  cancel(): void
  save(request: { minutes: number; note?: string }): Promise<EmployeeSaveError | undefined>
}) {
  const annual = record.annualLeave
  const initial = annual.openingMinutes === null ? null : annual.openingMinutes / 60
  const [hours, setHours] = useState<number | null>(initial)
  const [note, setNote] = useState("")
  const [touched, setTouched] = useState<Partial<Record<Part, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  const problems = annualOpeningProblems(hours, note)
  // A note that runs too long says so at once; the hours wait until they have been left or the form sent.
  const shown = (part: Part) => attempted || touched[part] || part === "note" ? problems[part] : undefined
  const dirty = hours !== initial || note !== ""

  useEffect(() => dirtyChange(dirty), [dirty, dirtyChange])

  function changed() {
    edit()
    setError("")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setAttempted(true)
    setError("")
    const first = (["hours", "note"] as const).find((part) => problems[part])
    if (first || hours === null) {
      event.currentTarget.querySelector<HTMLElement>(first === "note" ? "textarea" : '[data-slot="number-input-control"]')?.focus()
      return
    }
    const text = trimLeaveText(note)
    const problem = await save({ minutes: Math.round(hours * 60), ...(text && { note: text }) })
    if (!problem) return
    setError(problem.error)
    requestAnimationFrame(() => formError.current?.focus())
  }

  const message = (part: Part) => shown(part) &&
    <FieldError match className={styles.fieldError}><CircleAlert size={18} aria-hidden="true" /><span className="sr-only">錯誤：</span>{shown(part)}</FieldError>

  return (
    <form className={`${styles.detail} ${styles.form}`} onSubmit={submit} noValidate aria-busy={saving}>
      <DialogTitle className={`${draft.dialogTitle} ${styles.formTitle}`}>設定特休起始餘額</DialogTitle>
      <DialogDescription className={styles.headMeta}>
        <span>{record.name}</span>
        <span className={shared.number}>{record.employeeNo}</span>
        <span className={styles.muted}>{annual.set && annual.openingMinutes !== null && annual.setAt
          ? `目前 ${formatLeaveHours(annual.openingMinutes)}（${employeeTime(annual.setAt)} 設定）` : "尚未設定"}</span>
      </DialogDescription>

      <div className={`${styles.formBody} ${styles.annualForm}`} inert={saving}>
        {error && <p ref={formError} tabIndex={-1} className={`notice error ${styles.error}`} role="alert">
          <CircleAlert size={18} aria-hidden="true" />{error}
        </p>}
        <Field name="hours" invalid={shown("hours") ? true : undefined} className={styles.formField}>
          <FieldLabel className={`${panel.label} ${styles.fieldLabel}`}>
            起始餘額（小時）<span className="required-mark" aria-hidden="true">*</span>
          </FieldLabel>
          <NumberInput className={styles.hours} name="hours" locale="zh-TW" value={hours} min={0} max={2400} step={0.5} largeStep={8}
            format={{ maximumFractionDigits: 2 }} required
            onValueChange={(value) => { setHours(value); changed() }}>
            <NumberInputGroup className={styles.hoursGroup}>
              <NumberInputDecrement className={styles.hoursStep} aria-label="減少 0.5 小時">
                <Minus size={18} aria-hidden="true" />
              </NumberInputDecrement>
              <NumberInputControl className={`${draft.note} ${styles.hoursInput}`} placeholder="輸入今天的特休餘額，例如 16.5"
                autoFocus onBlur={() => setTouched((now) => ({ ...now, hours: true }))} />
              <NumberInputIncrement className={styles.hoursStep} aria-label="增加 0.5 小時">
                <Plus size={18} aria-hidden="true" />
              </NumberInputIncrement>
            </NumberInputGroup>
          </NumberInput>
          {message("hours")}
        </Field>
        <Field name="note" invalid={shown("note") ? true : undefined} className={styles.formField}>
          <FieldLabel className={`${panel.label} ${styles.fieldLabel}`}>備註</FieldLabel>
          <Textarea className={`${draft.note} ${styles.textarea}`} rows={2} autoResize value={note}
            placeholder={`例如餘額的來源，最多 ${annualNoteLimit} 字`}
            onValueChange={(value) => { setNote(value); changed() }}
            onBlur={() => setTouched((now) => ({ ...now, note: true }))} />
          {message("note")}
        </Field>
      </div>

      <div className={`${styles.detailFoot} ${styles.formFoot}`}>
        {dismissMessage && <p className={`notice error ${styles.dismiss}`} role="alert">{dismissMessage}</p>}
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
