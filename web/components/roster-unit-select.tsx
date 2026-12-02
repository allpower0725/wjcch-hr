"use client"

import { useTransition } from "react"
import { useRouter } from "next/navigation"
import { Check, ChevronDown, CircleCheck, Clock3, Hourglass, RotateCcw, ShieldCheck } from "lucide-react"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { reviewUnitStatusLabels, type ReviewUnit, type ReviewUnitStatus } from "../lib/roster-approval"
import type { RosterView } from "../lib/roster-calendar"
import { LoadingFeedback } from "./loading-state"
import styles from "./roster-workspace.module.css"
import reviewStyles from "./roster-approval.module.css"

const reviewStatusIcons = {
  draft: Clock3,
  ready: CircleCheck,
  awaitingUnit: Hourglass,
  submitted: CircleCheck,
  returned: RotateCcw,
  effective: ShieldCheck,
} satisfies Record<ReviewUnitStatus, typeof CircleCheck>

const rosterDepartmentOrder = ["管理部", "護理部", "醫療部"]

function orderRosterUnits(units: ReviewUnit[]) {
  const branchOrder = new Map(rosterDepartmentOrder.map((name, index) => [name, index]))
  const ranked = units.map((unit) => {
    const path = unit.id === 1 ? [-1] : unit.label.split("／").map((_, index, parts) => {
      const branch = parts.slice(0, index + 1).join("／")
      const rank = branchOrder.get(branch) ?? branchOrder.size
      branchOrder.set(branch, rank)
      return rank
    })
    return { unit, path }
  })
  return ranked.sort((left, right) => {
    for (let index = 0; index < Math.min(left.path.length, right.path.length); index += 1) {
      const difference = left.path[index] - right.path[index]
      if (difference !== 0) return difference
    }
    return left.path.length - right.path.length
  }).map(({ unit }) => unit)
}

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
  const options = orderRosterUnits(units)
  const items = options.map((unit) => ({ value: String(unit.id), label: unit.label }))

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
        <SelectTrigger className={`basic-button ${styles.trigger}`} title={selected?.label}>
          <SelectValue className={styles.triggerValue}>{() => selected?.name}</SelectValue>
          <ChevronDown className={styles.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
        <SelectContent className={styles.options} sideOffset={8} collisionPadding={12}>
          {options.map((unit) => {
            const status = review ? unit.status : undefined
            const StatusIcon = status && reviewStatusIcons[status]
            return (
              <SelectItem className={styles.option} key={unit.id} value={String(unit.id)} label={unit.label}>
                <span className={review ? reviewStyles.reviewOption : styles.value}>
                  <span className={styles.value}>{unit.label}</span>
                  {status && StatusIcon && <span className={reviewStyles.reviewProgress}>
                    <span>
                      {unit.received !== undefined && unit.total !== undefined && `${unit.received}/${unit.total} 人已送出 · `}
                      {reviewUnitStatusLabels[status]}
                      {status === "ready" && Boolean(unit.batchSize) && ` · 本批 ${unit.batchSize} 人`}
                    </span>
                    <StatusIcon className={reviewStyles.reviewStatusIcon} data-status={status} size={18} aria-hidden="true" />
                  </span>}
                </span>
                <SelectItemIndicator className={styles.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
              </SelectItem>
            )
          })}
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
