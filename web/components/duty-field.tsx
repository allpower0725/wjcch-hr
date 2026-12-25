import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { Check } from "lucide-react"
import { dutyBadge, dutyOf, dutyShifts } from "../lib/duty"
import { rangeLabel } from "../lib/roster-calendar"
import type { RosterDuty, RosterShiftType } from "../lib/roster-draft"
import { ShiftChip } from "./shift-chip"
import { Tip } from "./shift-times-section"
import dialog from "./shift-dialog.module.css"

/**
 * 加排值班: the unit's 值班 beside the shift or day off being edited, one at most. Nothing shows for units without any.
 * One the day has already stays on offer after the unit stopped using it.
 */
export function DutyField({ shifts, duty, saved, notice, change }: {
  shifts: RosterShiftType[]
  duty: RosterDuty | undefined
  saved: RosterDuty | undefined
  /** What to look at again about its times. */
  notice?: string
  change(duty: RosterDuty | undefined): void
}) {
  const offered = dutyShifts(shifts).map((shift) => ({ name: shift.name, duty: saved?.code === shift.code ? saved : dutyOf(shift) }))
  if (saved && !offered.some((item) => item.duty.code === saved.code)) {
    offered.push({ name: shifts.find((shift) => shift.kind === "duty" && shift.code === saved.code)?.name ?? "值班", duty: saved })
  }
  if (!offered.length) return null
  return (
    <div className={dialog.duties} role={offered.length > 1 ? "group" : undefined} aria-label={offered.length > 1 ? "加排值班" : undefined}>
      {offered.map((item) => <label key={item.duty.code} className={dialog.duty}>
        <Checkbox name="duty" value={item.duty.code} checked={duty?.code === item.duty.code}
          onCheckedChange={(checked) => change(checked === true ? item.duty : undefined)}>
          <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
        </Checkbox>
        <span aria-hidden="true"><ShiftChip tone="duty">{dutyBadge(item.name)}</ShiftChip></span>
        <span className={dialog.dutyText}><strong>加排{item.name}</strong>
          {item.duty.end > item.duty.start && <span>{rangeLabel(item.duty)}</span>}</span>
      </label>)}
      <div role="status">{duty && notice && <Tip tone="notice">{notice}</Tip>}</div>
    </div>
  )
}
