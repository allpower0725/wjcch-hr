"use client"

import type { ReactNode } from "react"
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@ui-sdk/react/meter"
import { TriangleAlert } from "lucide-react"
import { clock, dayLabel } from "../lib/attendance"
import {
  compensationLabels, formatMinutes, overtimeDate, overtimePeriod, overtimeShiftLabel, resultGaps, resultText, usageWarnings,
  type Compensation, type OvertimeCase, type OvertimeRequestBody, type OvertimeUsage,
} from "../lib/overtime"
import { ApprovalEvents } from "./approval-events"
import { ApprovalSteps } from "./roster-approval-actions"
import approval from "./roster-approval.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./overtime.module.css"

/** 補休 or 加班費 beside the other badges of a request. */
export const CompensationBadge = ({ value }: { value: Compensation }) => <li className={styles.compensation}>{compensationLabels[value]}</li>

/** 當日工時 13 小時 30 分／12 小時 over a bar that is full from the limit on. */
export function UsageMeter({ label, minutes, limit, over }: { label: string; minutes: number; limit: number; over: boolean }) {
  return (
    <Meter className={styles.meter} data-over={over ? "" : undefined} value={minutes} max={limit}
      getValueLabel={() => `${formatMinutes(minutes)}，${over ? "超過" : ""}上限 ${formatMinutes(limit)}`}>
      <MeterLabel>{label}</MeterLabel>
      <MeterValue><span className={styles.keep}>{formatMinutes(minutes)}</span>／<span className={styles.keep}>{formatMinutes(limit)}</span></MeterValue>
      <MeterTrack><MeterIndicator /></MeterTrack>
    </Meter>
  )
}

/** The work of the day and the overtime of the month with this request, each against its limit. */
export function UsageMeters({ usage, stale, children }: { usage: OvertimeUsage; stale?: boolean; children?: ReactNode }) {
  return (
    <div className={styles.usage} data-stale={stale ? "" : undefined}>
      <UsageMeter label="當日工時" minutes={usage.dayMinutes} limit={usage.dayLimit} over={usage.overDay} />
      <UsageMeter label="本月加班" minutes={usage.monthMinutes} limit={usage.monthLimit} over={usage.overMonth} />
      {children}
    </div>
  )
}

/** The limits this request passes, in words; nothing when it stays within both. */
export function UsageNotice({ usage, children }: { usage: OvertimeUsage | null; children?: ReactNode }) {
  const warnings = usage ? usageWarnings(usage) : []
  if (!warnings.length) return null
  return (
    <div className={styles.notice}>
      <TriangleAlert size={18} aria-hidden="true" />
      <div>
        {warnings.map((text) => <p key={text}>{text}</p>)}
        {children && <p><small>{children}</small></p>}
      </div>
    </div>
  )
}

/** A case's request, punches, route and record, in two columns where there is room. */
export function OvertimeSections({ detail }: { detail: OvertimeCase }) {
  const { overtime, status, steps, events } = detail
  return (
    <div className={styles.pair}>
      <div className={styles.column}>
        <section className={`${panel.panel} ${look.section}`} aria-labelledby="overtime-content-title">
          <h2 className={look.title} id="overtime-content-title">申請內容</h2>
          <RequestFacts overtime={overtime} />
          {overtime.usage && <>
            <UsageMeters usage={overtime.usage} />
            <p className={look.note}>本月排定工時 {formatMinutes(overtime.monthScheduledMinutes)}</p>
          </>}
        </section>
        {overtime.result && <section className={`${panel.panel} ${look.section}`} aria-labelledby="overtime-result-title">
          <h2 className={look.title} id="overtime-result-title">{status === "approved" ? "打卡與認列" : "打卡與認列試算"}</h2>
          <ResultFacts overtime={overtime} approved={status === "approved"} />
        </section>}
      </div>
      <div className={styles.column}>
        <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="overtime-steps-title">
          <h2 className={look.title} id="overtime-steps-title">簽核關卡</h2>
          <ApprovalSteps steps={steps} />
        </section>
        <section className={`${panel.panel} ${approval.stack}`} aria-labelledby="overtime-events-title">
          <h2 className={look.title} id="overtime-events-title">處理紀錄</h2>
          <ApprovalEvents events={events} />
        </section>
      </div>
    </div>
  )
}

function RequestFacts({ overtime }: { overtime: OvertimeRequestBody }) {
  const { workDate, shift, startsAt, endsAt, minutes, compensation, reason, late } = overtime
  return (
    <dl className={look.facts}>
      <div><dt>加班時間</dt><dd>{overtimePeriod(startsAt, endsAt)}（{formatMinutes(minutes)}）</dd></div>
      {workDate !== overtimeDate(startsAt) && <div><dt>計入日期</dt><dd>{dayLabel(workDate)}</dd></div>}
      <div><dt>申請方式</dt><dd>{late ? "事後補申請" : "事前申請"}</dd></div>
      <div><dt>換成</dt><dd>{compensationLabels[compensation]}</dd></div>
      <div><dt>當天班次</dt><dd>{shift ? overtimeShiftLabel({ ...shift, date: workDate }) : "尚未排班"}</dd></div>
      <div><dt>加班原因</dt><dd>{reason}</dd></div>
    </dl>
  )
}

/** The punches of the day and what they come to, once the overtime is over. */
function ResultFacts({ overtime, approved }: { overtime: OvertimeRequestBody; approved: boolean }) {
  const { workDate, startsAt, endsAt, punches, result } = overtime
  if (!result) return null
  const gaps = resultGaps(result, startsAt, endsAt)
  return (
    <dl className={look.facts}>
      <div><dt>當天打卡</dt><dd>{punches.length ? punches.map((punch) => clock(punch.at, workDate)).join("、") : "沒有打卡"}</dd></div>
      <div>
        <dt>{approved ? "認列時數" : "核准後認列"}</dt>
        <dd><strong>{result.state === "counted" ? formatMinutes(result.minutes) : resultText(result, startsAt, endsAt).label}</strong></dd>
      </div>
      {gaps.length > 0 && <div><dt>說明</dt><dd>{gaps.map((text) => <span key={text} className={styles.gap}>{text}</span>)}</dd></div>}
    </dl>
  )
}
