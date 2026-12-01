"use client"

import { useTransition } from "react"
import { useRouter } from "next/navigation"
import { Check, ChevronDown } from "lucide-react"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { reviewUnitStatusLabels, type ReviewUnit } from "../lib/roster-approval"
import type { RosterView } from "../lib/roster-calendar"
import { LoadingFeedback } from "./loading-state"
import styles from "./roster-workspace.module.css"
import reviewStyles from "./roster-approval.module.css"

export function RosterUnitSelect({ units, selectedId, month, date, view, review = false, caseId, monthExplicit = true }: {
  units: ReviewUnit[]
  selectedId: number
  month: string
  date: string
  view?: RosterView
  review?: boolean
  caseId?: string
  monthExplicit?: boolean
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const value = String(selectedId)
  const selected = units.find((unit) => unit.id === selectedId)
  const items = units.map((unit) => ({ value: String(unit.id), label: unit.label }))

  const select = (
      <Select items={items} value={value} presentation="auto" onValueChange={(next) => {
        if (next === null || next === value) return
        const search = new URLSearchParams({ unit: next, date })
        if (monthExplicit) search.set("month", month)
        if (view) search.set("view", view)
        if (caseId) search.set("case", caseId)
        startTransition(() => router.replace(`${review ? "/roster/approvals" : "/roster"}?${search}`, { scroll: false }))
      }}>
        <SelectLabel className={styles.label}>{review ? "簽核單位" : "排班單位"}</SelectLabel>
        <SelectTrigger className={styles.trigger} title={selected?.label}>
          <SelectValue className={styles.triggerValue}>{() => selected?.name}</SelectValue>
          <ChevronDown className={styles.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
        <SelectContent className={styles.options} sideOffset={8} collisionPadding={12}>
          {units.map((unit) => (
            <SelectItem className={styles.option} key={unit.id} value={String(unit.id)} label={unit.label}>
              <span className={review ? reviewStyles.reviewOption : styles.value}>
                <span className={styles.value}>{unit.label}</span>
                {review && unit.status && <span className={reviewStyles.reviewProgress}>
                  {unit.received !== undefined && unit.total !== undefined && `${unit.received}/${unit.total} 人已送出 · `}
                  {reviewUnitStatusLabels[unit.status]}
                </span>}
              </span>
              <SelectItemIndicator className={styles.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
  )

  return (
    <>
      {review ? <div className={reviewStyles.reviewUnitField}>{select}</div> : select}
      <LoadingFeedback message={pending ? review ? "讀取單位月班表…" : "載入排班人員…" : undefined} />
    </>
  )
}
