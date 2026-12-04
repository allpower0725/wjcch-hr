import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Check, ChevronDown } from "lucide-react"
import { offsetDate, shortRosterDate } from "../lib/roster-calendar"
import type { RosterSegment } from "../lib/roster-draft"
import panel from "./roster-workspace.module.css"
import styles from "./roster-draft.module.css"

const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"))
const minutes = ["00", "10", "20", "30", "40", "50"]

export function TimeFields({ kind, index, date, segment, issueId, change }: {
  kind: "start" | "end"
  index: number
  date?: string
  segment: RosterSegment
  issueId?: string
  change(value: Partial<RosterSegment>): void
}) {
  const title = kind === "start" ? "開始" : "結束"
  const nextDay = kind === "start" ? "startNextDay" : "endNextDay"
  const [hour, minute = ""] = segment[kind].split(":")
  const timeLabel = `${title}時間，第 ${index + 1} 段`
  const dates = [
    { value: "same", label: date ? `${shortRosterDate(date)} 當日` : "當日" },
    { value: "next", label: date ? `${shortRosterDate(offsetDate(date, 1))} 次日` : "次日" },
  ]
  return (
    <div className={styles.timeGroup}>
      <span className={styles.timeLabel} aria-hidden="true">{title}時間</span>
      <Select items={dates} value={segment[nextDay] ? "next" : "same"} name={`${nextDay}-${index}`}
        presentation="popover" onValueChange={(value) => {
          if (value === "same" || value === "next") change({ [nextDay]: value === "next" })
        }}>
        <SelectLabel className="sr-only">{title}日期，第 {index + 1} 段</SelectLabel>
        <SelectTrigger className={`${styles.select} ${styles.dateSelect}`} aria-invalid={Boolean(issueId)} aria-describedby={issueId}>
          <SelectValue /><ChevronDown size={16} aria-hidden="true" />
        </SelectTrigger>
        <SelectContent className={panel.options} sideOffset={4}>
          {dates.map((item) => (
            <SelectItem key={item.value} value={item.value} className={panel.option}>
              {item.label}<SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className={styles.timeParts}>
        <TimePart label={`${timeLabel}，小時`} name={`${kind}-${index}-hour`} placeholder="時"
          value={hour} options={hours} issueId={issueId} onChange={(value) =>
            change({ [kind]: `${value}:${minutes.includes(minute) ? minute : ""}` })} />
        <span aria-hidden="true">:</span>
        <TimePart label={`${timeLabel}，分鐘`} name={`${kind}-${index}-minute`} placeholder="分"
          value={minute} options={minutes} issueId={issueId}
          onChange={(value) => change({ [kind]: `${hour}:${value}` })} />
      </div>
    </div>
  )
}

export function TimePart({ label, name, placeholder, value, options, issueId, onChange }: {
  label: string
  name: string
  placeholder: string
  value: string
  options: string[]
  issueId?: string
  onChange(value: string): void
}) {
  return (
    <Select items={options} name={name} value={value || null} placeholder={placeholder}
      itemToLabel={(item) => item} presentation="auto" required
      onValueChange={(next) => { if (next !== null) onChange(next) }}>
      <SelectLabel className="sr-only">{label}</SelectLabel>
      <SelectTrigger className={`${styles.select} ${styles.timePart}`}
        aria-invalid={Boolean(issueId)} aria-describedby={issueId}>
        <SelectValue /><ChevronDown size={14} aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className={`${panel.options} ${styles.timeOptions}`} sideOffset={4}>
        {options.map((option) => (
          <SelectItem key={option} value={option} className={panel.option}>
            {option}<SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
