"use client"

import { useMemo, useRef, useState, type FormEvent } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Textarea } from "@ui-sdk/react/textarea"
import { ArrowRight, Send, X } from "lucide-react"
import { shortRosterDate } from "../lib/roster-calendar"
import { sheetReminders, type SheetRules } from "../lib/roster-reminders"
import { rosterMonthLabel, type ApprovalFailure, type ApprovalPost, type HospitalAction } from "../lib/roster-approval"
import { blankDates, dateRuns, plannedHere, stampLabel, type SheetDifference, type SheetProblem, type SheetRow, type UnitSheet } from "../lib/unit-sheet"
import { HospitalActionField } from "./roster-approval-actions"
import { RosterChanges } from "./roster-changes"
import { MoreLine, ReminderLines } from "./sheet-status"
import buttons from "./action-button.module.css"
import dialog from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./unit-sheet-send.module.css"

const peopleShown = 4
/** More changed days than this are only counted, so that the route and the buttons stay in sight. */
const changesShown = 12
export type SendRequest = Omit<Extract<ApprovalPost, { action: "unitSend" }>, "action" | "unitId" | "month" | "baseKey" | "revision" | "changes">

export function SheetSendDialog({ sheet, rows, rules, holidays, changed, senderName, send, close, reload, finalFocus }: {
  sheet: UnitSheet
  rows: ReadonlyMap<number, SheetRow>
  rules: SheetRules | undefined
  holidays: ReadonlySet<string> | undefined
  changed: SheetDifference[]
  senderName: string | undefined
  /** Sends it; what comes back is why it was not. */
  send(request: SendRequest): Promise<ApprovalFailure | undefined>
  close(): void
  /** Reads the sheet again, keeping what was changed. */
  reload(): void
  finalFocus(): HTMLElement | null
}) {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<ApprovalFailure>()
  const [hospitalAction, setHospitalAction] = useState<HospitalAction | null>(null)
  const [reason, setReason] = useState("")
  const lock = useRef(false)
  const { stage, version, month } = sheet
  const row = (id: number) => rows.get(id)!
  const sent = sheet.people.filter((person) => plannedHere(row(person.employeeId)))
  const empty = sheet.people.filter((person) => !row(person.employeeId).size && person.status !== "leave")
  // Another unit's days are no part of what is sent, but whoever has them is not blank all month.
  const blanks = sheet.people.filter((person) => row(person.employeeId).size).map((person) => ({ person, dates: blankDates(row(person.employeeId), person.employeeId, month, sheet.longLeaves) }))
    .filter((item) => item.dates.length)
  const blankDays = blanks.reduce((total, item) => total + item.dates.length, 0)
  // Whoever is still blank is sent that way, so the blanks no longer count as days that can be filled.
  const { list: reminders } = useMemo(() => sheetReminders({ sheet, people: sheet.people, rows, rules, holidays, settled: true }), [sheet, rows, rules, holidays])
  const changedDays = changed.reduce((total, item) => total + item.days.length, 0)
  const changedTitle = sheet.previous.length ? "和生效中的班表不同" : "您改過的內容"

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (lock.current) return
    if (stage.needsHospitalAction && !hospitalAction) {
      setFailure({ status: 422, error: "請選擇院級知會或院級簽核。" })
      return
    }
    lock.current = true
    setPending(true)
    setFailure(undefined)
    const problem = await send(stage.hospitalSender ? { approveOnSubmit: true, reason: reason.trim() }
      : stage.needsHospitalAction && hospitalAction ? { hospitalAction } : {})
    lock.current = false
    setPending(false)
    setFailure(problem)
  }

  return (
    <Dialog open presentation="auto" dismissible={!pending} onOpenChange={(open) => { if (!open && !pending) close() }}>
      <DialogContent className={`${dialog.dialog} ${styles.dialog}`} initialFocus="content" finalFocus={finalFocus}>
        <form className={styles.stack} onSubmit={submit} noValidate aria-busy={pending}>
          <header className={styles.header}>
            <DialogTitle className={dialog.dialogTitle}>送出全單位班表</DialogTitle>
            <DialogDescription>{sheet.unit.name}・{rosterMonthLabel(month)}・{sent.length} 人</DialogDescription>
          </header>
          <div className={styles.body} inert={pending}>
            {failure && <div className={styles.box} data-tone="error" role="alert">
              <h3>{failure.error}</h3>
              {failure.problems && <Problems problems={failure.problems} />}
              {failure.stale && <Button type="button" className={buttons.basic} data-tone="neutral" onClick={reload}>載入對方的修改，保留我的編輯</Button>}
            </div>}
            {stage.replaces && version && <p className={styles.box} data-tone="notice"><strong>前一份會失效。</strong>
              {stampLabel(version.submittedAt)} 送出{version.waitingFor ? `、${version.waitingFor}簽核中` : ""}的班表，改由這一份取代並重新簽核。</p>}
            {!stage.replaces && sheet.effective && <p className={styles.box}>核准前仍依目前生效的班表，核准後由這一份取代。</p>}
            {blanks.length > 0 && <div className={styles.box} data-tone="notice">
              <h3>還有 {blanks.length} 人 {blankDays} 天未排</h3>
              <ul>{blanks.slice(0, peopleShown).map(({ person, dates }) =>
                <li key={person.employeeId}><strong>{person.name}</strong><span>{dateRuns(dates)}</span></li>)}</ul>
              {blanks.length > peopleShown && <details><summary>另有 {blanks.length - peopleShown} 人</summary>
                <ul>{blanks.slice(peopleShown).map(({ person, dates }) =>
                  <li key={person.employeeId}><strong>{person.name}</strong><span>{dateRuns(dates)}</span></li>)}</ul></details>}
            </div>}
            {empty.length > 0 && <p className={styles.box} data-tone="notice">
              <strong>整月未排，這次不會送出：</strong>{empty.map((person) => person.name).join("、")}</p>}
            {reminders.length > 0 && <div className={styles.box} data-tone="notice">
              <h3>送出前提醒</h3>
              <ReminderLines list={reminders} />
            </div>}
            <section>
              <h3>簽核流程</h3>
              <ol className={styles.route}>
                <li>{senderName ? `${senderName}（您）` : "您"}{stage.hospitalSender ? "送出並核准" : "送出"}</li>
                {sheet.route.filter((step) => !(stage.hospitalSender && step.hospital)).map((step, index) => <li key={index} data-next={index === 0 || undefined}>
                  <ArrowRight size={16} aria-hidden="true" />
                  <span>{step.employee ?? "待分派"}{step.hospital ? "・院級" : step.units?.length ? `・${step.units.join("、")}主管` : ""}</span></li>)}
              </ol>
            </section>
            {stage.needsHospitalAction && <HospitalActionField value={hospitalAction} recipient={stage.hospitalRecipient} disabled={pending}
              change={(value) => { setHospitalAction(value); setFailure(undefined) }} />}
            {stage.hospitalSender && <Field>
              <FieldLabel className={panel.label}>簽核意見</FieldLabel>
              <Textarea className={dialog.note} name="reason" rows={2} maxLength={500} value={reason} placeholder="選填，最多 500 字"
                onChange={(event) => setReason(event.target.value)} />
            </Field>}
            {changed.length > 0 && (changedDays > changesShown ? <section>
              <h3>{changedTitle}</h3>
              <MoreLine title={changedTitle} text={`${changed.length} 人 ${changedDays} 天`} wide><RosterChanges changes={changed} shifts={sheet.shifts} all /></MoreLine>
            </section> : <section>
              <h3>{changedTitle}（{changed.length} 人 {changedDays} 天）</h3>
              <RosterChanges changes={changed} shifts={sheet.shifts} />
            </section>)}
          </div>
          <footer className={styles.footer}>
            <DialogClose render={<Button />} type="button" className={buttons.basic} data-tone="neutral" disabled={pending}>
              <X size={17} aria-hidden="true" /><span>取消</span></DialogClose>
            <Button type="submit" className={buttons.basic} data-tone="primary" data-fill="" disabled={pending} focusableWhenDisabled>
              <Send size={17} aria-hidden="true" /><span>{pending ? "送出中…" : stage.hospitalSender ? "確認送出並核准" : "確認送出"}</span></Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** What keeps the sheet from being sent, by person; the same cells are marked on the sheet. */
function Problems({ problems }: { problems: SheetProblem[] }) {
  return <ul>{problems.map((problem, index) => <li key={index}><strong>{problem.name}</strong>
    <span>{problem.date && `${shortRosterDate(problem.date)} `}{problem.message}</span></li>)}</ul>
}
