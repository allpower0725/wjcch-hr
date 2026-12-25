"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Check, Trash2, X } from "lucide-react"
import { presetSegments, rosterDateLabel, rosterShiftFor } from "../lib/roster-calendar"
import { rosterSegmentIssue, type RosterEntry, type RosterShiftType } from "../lib/roster-draft"
import { withDuty } from "../lib/duty"
import { DutyField } from "./duty-field"
import { shiftTimes } from "./shift-chip"
import { ShiftNoteField } from "./shift-note-field"
import { keyedSegments, plainSegments, ShiftTimesSection } from "./shift-times-section"
import buttons from "./action-button.module.css"
import styles from "./roster-draft.module.css"
import dialog from "./shift-dialog.module.css"

/** Someone's day in 全單位排班: the times and note of the shift on it, changed on the sheet only. */
export function SheetCellDialog({ name, date, entry, shifts, dutyIssue, apply, close, finalFocus }: {
  name: string
  date: string
  entry: RosterEntry
  shifts: RosterShiftType[]
  /** What to look at again about the 值班 of this day. */
  dutyIssue(entry: RosterEntry): string | undefined
  apply(entry: RosterEntry | null): void
  close(): void
  finalFocus(): HTMLElement | null
}) {
  const shift = rosterShiftFor(entry, shifts)
  const working = entry.kind === "work"
  const [segments, setSegments] = useState(() => keyedSegments(entry.segments))
  const [note, setNote] = useState(entry.note ?? "")
  const [duty, setDuty] = useState(entry.duty)
  const issue = working ? rosterSegmentIssue(segments) : undefined
  const title = working ? shift?.name.replace(/\s*班$/, "") === entry.code ? `${entry.code} 班` : `${entry.code} ${shift?.name ?? ""}` : shift?.name ?? entry.code

  /** The day as the dialog has it. */
  function drafted(): RosterEntry {
    const trimmed = note.trim() || null
    return withDuty<RosterEntry>(entry.kind === "work" ? { ...entry, note: trimmed, segments: plainSegments(segments) } : { ...entry, note: trimmed }, duty)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!issue) apply(drafted())
  }

  return (
    <Dialog open presentation="auto" onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent className={`${styles.dialog} ${styles.shiftDialog}`} initialFocus="content" finalFocus={finalFocus}>
        <div className={`${styles.dialogStack} ${dialog.stack}`}>
          <header className={dialog.header}>
            <div className={dialog.date} aria-hidden="true"><span>{Number(date.slice(5, 7))} 月</span><strong>{Number(date.slice(8))}</strong></div>
            <div>
              <DialogTitle className={styles.dialogTitle}>{name}　{title}</DialogTitle>
              <DialogDescription className={dialog.description}>
                {rosterDateLabel(date)}{working && shift?.defaults.length ? `・預設 ${shiftTimes(shift.defaults)}` : ""}</DialogDescription>
            </div>
          </header>
          <form className={styles.form} onSubmit={submit} noValidate>
            <div className={`${styles.fields} ${dialog.fields}`}>
              {working && <ShiftTimesSection segments={segments} date={date} valid={!issue} error={issue?.message} invalid={issue?.invalid}
                outlined change={setSegments}
                applyDefaults={shift?.defaults.length ? () => setSegments(keyedSegments(presetSegments(shift))) : undefined} />}
              <DutyField shifts={shifts} duty={duty} saved={entry.duty} notice={duty && !issue ? dutyIssue(drafted()) : undefined} change={setDuty} />
              <ShiftNoteField note={note} change={setNote} />
            </div>
            <div className={`${dialog.footer} ${styles.formActions}`}>
              <Button type="button" className={buttons.basic} data-tone="danger" onClick={() => apply(null)}>
                <Trash2 size={17} aria-hidden="true" /><span>清為未排</span></Button>
              <DialogClose render={<Button />} type="button" className={buttons.basic} data-tone="neutral">
                <X size={17} aria-hidden="true" /><span>取消</span></DialogClose>
              <Button type="submit" className={buttons.basic} data-tone="primary" data-fill="" disabled={Boolean(issue)} focusableWhenDisabled>
                <Check size={17} aria-hidden="true" /><span>套用</span></Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  )
}
