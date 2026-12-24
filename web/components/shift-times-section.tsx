import { Fragment, useId, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { CircleAlert, Clock, Info, Plus, RotateCcw, Trash2 } from "lucide-react"
import { durationLabel, rosterAllowanceNote, rosterHours, segmentGap, segmentRanges } from "../lib/roster-calendar"
import type { RosterSegment } from "../lib/roster-draft"
import { TimeFields } from "./shift-segment-fields"
import buttons from "./action-button.module.css"
import styles from "./roster-draft.module.css"
import dialog from "./shift-dialog.module.css"

export type KeyedSegment = RosterSegment & { key: number }
const blankSegment: RosterSegment = { start: "", end: "", startNextDay: false, endNextDay: false }
export const keyedSegments = (segments: RosterSegment[]): KeyedSegment[] =>
  (segments.length ? segments : [blankSegment]).map((segment, key) => ({ key, ...segment }))
export const plainSegments = (segments: KeyedSegment[]): RosterSegment[] =>
  segments.map(({ start, end, startNextDay, endNextDay }) => ({ start, end, startNextDay, endNextDay }))

/** The hours of a shift and the times it runs, to change part by part: the same in 新增班次 and in 全單位排班. */
export function ShiftTimesSection({ segments, date, valid, error, invalid, conflict, outlined, change, applyDefaults }: {
  segments: KeyedSegment[]
  date?: string
  /** Whether the times can be counted as they stand. */
  valid: boolean
  error?: string
  /** The parts the error is about; without any it is about the whole day. */
  invalid?: ReadonlySet<number>
  /** The times run into another day's shift. */
  conflict?: boolean
  outlined?: boolean
  change(segments: KeyedSegment[]): void
  /** Puts back the shift's own times; missing for a shift without any. */
  applyDefaults?(): void
}) {
  const id = useId()
  const totals = valid ? rosterHours(segmentRanges(segments)) : undefined
  const first = invalid?.size ? Math.min(...invalid) : undefined
  const button = outlined ? `${styles.timingAction} ${buttons.basic}` : styles.timingAction
  const alert = error && <p id={`${id}-error`} className={styles.timeError} role="alert" tabIndex={-1} data-time-error>
    <CircleAlert size={18} aria-hidden="true" />{error}</p>
  return (
    <>
      <div className={dialog.metrics}>
        <div>
          <span>工作時數</span>
          <output aria-label="工作時數">{totals ? durationLabel(totals.work) : "—"}</output>
        </div>
        <div>
          <span>加給時數</span>
          <output aria-label="加給時數">{totals ? durationLabel(totals.allowance) : "—"}</output>
        </div>
        <p>{rosterAllowanceNote}</p>
      </div>
      <section className={dialog.panel} data-kind="work" data-time-invalid={conflict || undefined} aria-labelledby={`${id}-title`}>
        <div className={dialog.panelTitle}>
          <h3 id={`${id}-title`}>排定時段</h3>
          {applyDefaults && <Button type="button" className={button} data-tone={outlined ? "neutral" : undefined} onClick={applyDefaults}>
            {outlined && <RotateCcw size={17} aria-hidden="true" />}<span>套用班別預設</span>
          </Button>}
        </div>
        <div className={dialog.panelBody}>
          <p className={styles.shiftHelp}>24 小時制，分鐘以 10 分鐘為單位。</p>
          {first === undefined && alert}
          {segments.map((segment, index) => {
            const wrong = invalid?.has(index)
            const issueId = wrong ? `${id}-error` : undefined
            const gap = valid ? segmentGap(segments, index) : undefined
            const update = (value: Partial<RosterSegment>) =>
              change(segments.map((item) => item.key === segment.key ? { ...item, ...value } : item))
            return (
              <Fragment key={segment.key}>
                {index === first && alert}
                {gap && <p className={dialog.gap} data-punch={gap.punch || undefined}>{gap.text}</p>}
                <fieldset className={`${styles.segment} ${dialog.segment}`} data-time-invalid={wrong || undefined} aria-describedby={issueId}>
                  <legend>第 {index + 1} 段</legend>
                  <TimeFields kind="start" index={index} date={date} segment={segment} issueId={issueId} change={update} />
                  <TimeFields kind="end" index={index} date={date} segment={segment} issueId={issueId} change={update} />
                  {segments.length > 1 && <Button type="button" className={button} data-tone={outlined ? "danger" : undefined}
                    onClick={() => change(segments.filter((item) => item.key !== segment.key))}>
                    {outlined && <Trash2 size={17} aria-hidden="true" />}<span>移除第 {index + 1} 段</span></Button>}
                </fieldset>
              </Fragment>
            )
          })}
          <Tip tone="notice" id={`${id}-gap`}>若新增時段的開始時間跟上一時段的結束時間相隔 3 小時以上，就必須打卡</Tip>
          <Button type="button" className={`${styles.timingAction} ${dialog.add}`} aria-describedby={`${id}-gap`}
            onClick={() => change([...segments, { key: Math.max(...segments.map((item) => item.key)) + 1, ...blankSegment }])}>
            <Plus size={18} aria-hidden="true" />新增時段</Button>
        </div>
      </section>
    </>
  )
}

/** What a part of the form asks people to know before they fill it in; amber where it asks something of them. */
export function Tip({ id, tone, children }: { id?: string; tone?: "notice"; children: ReactNode }) {
  const Icon = tone ? Clock : Info
  return <p id={id} className={dialog.tip} data-tone={tone}><Icon size={20} aria-hidden="true" /><span>{children}</span></p>
}
