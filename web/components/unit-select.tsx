"use client"

import type { CSSProperties } from "react"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Check, ChevronDown } from "lucide-react"
import { unitLabels, type EmployeeUnit } from "../lib/employee-maintenance"
import panel from "./roster-workspace.module.css"
import styles from "./employee-maintenance.module.css"

const allUnits = "all"

/** One unit with those below it, or every unit (null). Options indent by tree depth; the trigger shows the full path. */
export function UnitSelect({ units, value, all = "全部單位", change }: {
  units: EmployeeUnit[]
  value: number | null
  /** What the choice of every unit is called. */
  all?: string
  change(unit: number | null): void
}) {
  const labels = unitLabels(units)
  const items = [{ value: allUnits, label: all, depth: 0 },
    ...units.map((unit) => ({ value: String(unit.id), label: labels.get(unit.id) ?? unit.name, name: unit.name, depth: unit.depth }))]
  const selected = items.find((item) => item.value === (value === null ? allUnits : String(value)))
  return (
    <Select items={items} value={selected?.value ?? allUnits} presentation="auto" onValueChange={(next) => {
      if (next !== null) change(next === allUnits ? null : Number(next))
    }}>
      <div className={styles.filter}>
        <SelectLabel className={styles.filterLabel}>單位</SelectLabel>
        <SelectTrigger className={panel.trigger} title={selected?.label}>
          <SelectValue className={panel.triggerValue}>{() => selected?.label}</SelectValue>
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
        </SelectTrigger>
      </div>
      <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
        {items.map((item) => (
          <SelectItem className={`${panel.option} ${styles.unitOption}`} key={item.value} value={item.value} label={item.label}
            style={{ "--depth": item.depth } as CSSProperties}>
            <span className={panel.value}>{"name" in item ? item.name : item.label}</span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
