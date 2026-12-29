"use client"

import { AlertDialog, AlertDialogClose, AlertDialogContent } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Users } from "lucide-react"
import { taipeiStamp } from "../lib/leave-request"
import { rosterDateLabel, shortRosterDate } from "../lib/roster-calendar"
import type { UnitSheet } from "../lib/unit-sheet"
import type { SheetClash } from "../lib/unit-sheet-state"
import { ConfirmHead } from "./message"
import { ChangeSide } from "./roster-changes"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"
import styles from "./unit-sheet-clash.module.css"

/** The days two people changed differently, with both shifts, to take one side for all of them. It stays until one is chosen. */
export function SheetClashDialog({ sheet, clashes, finalFocus, choose }: {
  sheet: UnitSheet
  clashes: SheetClash[]
  finalFocus(): HTMLElement | null
  choose(side: "mine" | "theirs"): void
}) {
  const people = sheet.people.map((person) => ({ person, days: clashes.filter((clash) => clash.employeeId === person.employeeId) }))
    .filter(({ days }) => days.length)
  const [date, time] = sheet.plan ? taipeiStamp(sheet.plan.updatedAt).split("T") : []
  return (
    <AlertDialog open onOpenChange={(open, details) => {
      if (open) return
      if (details.returnValue === "mine" || details.returnValue === "theirs") choose(details.returnValue)
      else details.cancel()
    }}>
      <AlertDialogContent className={`${draft.dialog} ${styles.dialog}`} finalFocus={finalFocus} onKeyDown={(event) => event.stopPropagation()}>
        <ConfirmHead icon={Users} message={{ title: `${clashes.length} 天兩邊改得不同`,
          text: <p>{sheet.plan ? <><strong>{sheet.plan.updatedBy}</strong> 在 {shortRosterDate(date!)} {time} 儲存了不同的內容。</> : "這幾天的班表已由別人更新。"}</p> }} />
        <ul className={styles.people}>{people.map(({ person, days }) => <li key={person.employeeId}>
          <strong>{person.name}</strong>
          <ul>{days.map((day) => <li key={day.date}>
            <span className={styles.date}>{rosterDateLabel(day.date)}</span>
            <span className={styles.side}><span>對方</span><ChangeSide entry={day.theirs} shifts={sheet.shifts} /></span>
            <span className={styles.side}><span>我的</span><ChangeSide entry={day.mine} shifts={sheet.shifts} /></span>
          </li>)}</ul>
        </li>)}</ul>
        <div className={draft.actions}>
          <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="neutral" value="theirs">全部採用對方的</AlertDialogClose>
          <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="primary" value="mine">全部採用我的</AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
