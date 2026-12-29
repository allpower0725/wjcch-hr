"use client"

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { NumberInput, NumberInputDecrement, NumberInputGroup, NumberInputIncrement } from "@ui-sdk/react/number-input"
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack } from "@ui-sdk/react/progress"
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs"
import { Toggle, ToggleGroup } from "@ui-sdk/react/toggle"
import { Check, ChevronDown, Minus, Pencil, Plus, RefreshCw, Trash2, TriangleAlert, WandSparkles, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import {
  autoLimits, autoModeLabels, needLabels, settingIssue, spanLabel, suggestedDaysOff, type AutoFilled, type AutoMode, type AutoPerson,
  type AutoSetting, type AutoSpan,
} from "../lib/auto-roster"
import {
  autoPlans, autoShifts, blanksToFill, filledCells, plainDaysOff, plannable, refillable, withoutShifts, type AutoPost, type AutoView,
} from "../lib/auto-roster-plan"
import { periodText } from "../lib/period"
import { dayMinutes, monthDates } from "../lib/roster-calendar"
import type { RosterShiftType } from "../lib/roster-draft"
import { shiftBadge } from "../lib/roster-view"
import { editedRow, toChanges, withEdits, type SheetPerson, type SheetRow } from "../lib/unit-sheet"
import type { FilledCells, SheetCell, SheetWork } from "../lib/unit-sheet-state"
import { NumberControl } from "./number-control"
import { ConfirmHead } from "./message"
import { Notice } from "./notice"
import { ShiftChip, typeTone } from "./shift-chip"
import buttons from "./action-button.module.css"
import chips from "./shift-chip.module.css"
import draftStyles from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./unit-sheet-auto.module.css"

export type AutoResult = {
  filled: AutoFilled[]
  /** Cells an earlier run filled, taken back before this one. */
  cleared: SheetCell[]
  known: FilledCells
  setting: AutoSetting
  holidays: string[]
  /** The days off each person was to get. */
  daysOff: Record<string, number>
}
/** The setting as it is typed: a number may be missing. */
type Draft = { spans: AutoSpan[]; maxRun: number | null; restHours: number | null; people: AutoPerson[] }
type Failure = { error: string; reread?: boolean; stale?: boolean }

const toDraft = ({ spans, maxRun, minRest, people }: AutoSetting): Draft => ({ spans, maxRun, restHours: minRest / 60, people })
const toSetting = (draft: Draft): AutoSetting =>
  ({ spans: draft.spans, maxRun: draft.maxRun ?? NaN, minRest: Math.round((draft.restHours ?? NaN) * 60), people: draft.people })
/** The spans with their places, day before night as under the sheet. */
const daytimeFirst = (spans: AutoSpan[]) => [...spans.entries()].sort(([, first], [, second]) =>
  Number(first.start < 360) - Number(second.start < 360) || first.start - second.start)
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
/** Said below the setting, where it moves nothing that is being typed in. */
const issueId = "auto-roster-issue"
const failed = "暫時無法使用自動排班，請稍後再試。"

/** 自動排班: how many days off each person has this month, and what the unit needs; it fills the blanks of the sheet, which is not saved by it. */
export function SheetAutoDialog({ work, people, identity, daysOff, changeDaysOff, changeSetting, apply, close, reload, finalFocus }: {
  work: SheetWork
  people: SheetPerson[]
  identity: string
  /** The days off changed for some of them, kept while the sheet is open. */
  daysOff: ReadonlyMap<number, number>
  changeDaysOff(employeeId: number, days: number): void
  /** The unit's setting was saved. */
  changeSetting(setting: AutoSetting): void
  apply(result: AutoResult): void
  close(): void
  /** Reads the sheet again, keeping what was changed. */
  reload(): void
  finalFocus(): HTMLElement | null
}) {
  const { sheet } = work
  const { unit, month, shifts } = sheet
  const [view, setView] = useState<AutoView>()
  const [draft, setDraft] = useState<Draft>()
  const [tab, setTab] = useState<"month" | "unit">("month")
  const [pending, setPending] = useState<"save" | "run">()
  const [failure, setFailure] = useState<Failure>()
  const [saved, setSaved] = useState(false)
  const [asking, setAsking] = useState(false)
  const [span, setSpan] = useState<number | "new">()
  const [reading, setReading] = useState(0)
  const lock = useRef(false)
  const body = useRef<HTMLDivElement>(null)

  // Both tabs scroll in the same place; each opens at its top.
  useEffect(() => { if (body.current) body.current.scrollTop = 0 }, [tab])

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(`/api/roster/auto?${new URLSearchParams({ unit: String(unit.id), month })}`, { signal: controller.signal })
        const result = await response.json().catch(() => null)
        if (!response.ok || !result?.setting) throw new Error(result?.error || failed)
        const found = result as AutoView
        setView(found)
        setDraft(toDraft(found.setting))
        setTab(found.suggested ? "unit" : "month")
      } catch (problem) {
        if (!controller.signal.aborted) setFailure({ reread: true, error: problem instanceof Error && !(problem instanceof TypeError) ? problem.message : failed })
      }
    })()
    return () => controller.abort()
  }, [unit.id, month, reading])

  const dirty = view !== undefined && draft !== undefined && JSON.stringify(toSetting(draft)) !== JSON.stringify(view.setting)
  const issue = draft && settingIssue(toSetting(draft))

  function leave() {
    if (pending) return
    if (dirty) setAsking(true)
    else close()
  }

  async function post(body: AutoPost) {
    try {
      const response = await fetch("/api/roster/auto", {
        method: "POST",
        headers: { "Content-Type": "application/json", [rosterIdentityHeader]: identity },
        body: JSON.stringify(body),
      })
      const result = await response.json().catch(() => null)
      return response.ok && result ? result : { status: response.status, stale: result?.stale, error: result?.error || failed }
    } catch {
      return { status: 503, error: "連線中斷，請稍後再試。" }
    }
  }

  /** One request at a time; what comes back as an error is shown at the top. */
  async function ask(kind: "save" | "run", body: AutoPost, done: (result: unknown) => void) {
    if (lock.current) return
    lock.current = true
    setPending(kind)
    setFailure(undefined)
    setSaved(false)
    const result = await post(body)
    lock.current = false
    setPending(undefined)
    if (result.error) setFailure({ error: result.error, stale: result.stale, reread: result.status === 409 && !result.stale })
    else done(result)
  }

  function save() {
    if (!view || !draft || issue) return
    const setting = toSetting(draft)
    void ask("save", { action: "setting", unitId: unit.id, month, revision: view.revision, setting }, (result) => {
      setView({ ...view, revision: (result as { revision: number }).revision, setting, suggested: false })
      changeSetting(setting)
      setSaved(true)
      setTab("month")
    })
  }

  const plan = useMemo(() => view && monthPlan(work, view), [work, view])
  const daysFor = (id: number) => {
    const own = plan!.people.get(id)!
    return Math.max(own.off, daysOff.get(id) ?? own.suggested)
  }

  function run() {
    if (!view || !plan || view.suggested || dirty || !plan.blanks) return
    const wanted = Object.fromEntries(people.map((person) => [person.employeeId, daysFor(person.employeeId)]))
    void ask("run", { action: "run", unitId: unit.id, month, revision: view.revision, baseKey: sheet.baseKey, daysOff: wanted, changes: toChanges(plan.edits) }, (result) => {
      apply({ filled: (result as { filled: AutoFilled[] }).filled, cleared: plan.cleared, known: plan.known, setting: view.setting, holidays: view.holidays,
        daysOff: wanted })
    })
  }

  const missing = (setting: Pick<AutoSetting, "people">) => {
    const ids = withoutShifts(setting)
    return people.filter((person) => ids.has(person.employeeId)).map((person) => person.name)
  }
  const unchosen = view ? missing(view.setting) : []
  const choosing = draft ? missing(draft) : []
  const notReady = !view ? undefined : view.suggested ? "單位設定尚未儲存，請先確認並儲存。" : dirty ? "單位設定有未儲存的變更，請先儲存。"
    : plan && !plan.blanks && unchosen.length < people.length ? "沒有需要補排的空白格。" : undefined
  return (
    <Dialog open dismissible={!pending} onOpenChange={(open, details) => {
      if (open) return
      details.cancel()
      leave()
    }}>
      <DialogContent className={styles.dialog} initialFocus="content" finalFocus={finalFocus}>
        <Tabs className={styles.stack} value={tab} onValueChange={(value) => { setTab(value === "unit" ? "unit" : "month"); setSaved(false) }}>
          <header className={styles.header}>
            <div>
              <DialogTitle className={styles.title}>自動排班</DialogTitle>
              <DialogDescription className={styles.description}>{unit.name}・{periodText("month", month).name}</DialogDescription>
            </div>
            {view && <TabsList className={styles.tabs} aria-label="自動排班項目" inert={pending !== undefined}>
              <TabsTab className={styles.tab} value="month">本月排班</TabsTab>
              <TabsTab className={styles.tab} value="unit">單位設定</TabsTab>
            </TabsList>}
          </header>
          <div ref={body} className={styles.body} inert={pending !== undefined} aria-busy={pending !== undefined || (!view && !failure)}>
            {failure && <div className={styles.failure} role="alert">
              <Notice tone="error" text={failure.error} />
              {(failure.stale || failure.reread) && <Button className={buttons.basic} data-tone="neutral" onClick={() => {
                if (failure.stale) { reload(); return }
                setFailure(undefined)
                setView(undefined)
                setReading((count) => count + 1)
              }}><RefreshCw size={17} aria-hidden="true" /><span>{failure.stale ? "載入對方的修改，保留我的編輯" : "重新載入"}</span></Button>}
            </div>}
            {!view && !failure && <div className={styles.loading} role="status"><div aria-hidden="true" />讀取自動排班…</div>}
            {view && draft && plan && <>
              <TabsPanel className={styles.panel} value="month">
                {saved && <Notice tone="done" role="status" text="單位設定已儲存。" />}
                {notReady && <Notice tone="info" text={notReady} />}
                {!view.suggested && !dirty && unchosen.length > 0 && <Notice tone="info" more="請到單位設定選擇"
                  text={`尚未選可上班別，不會自動排入：${unchosen.join("、")}。`} />}
                <dl className={styles.facts}>
                  <div><dt>保留已排</dt><dd>{plan.kept} 格</dd></div>
                  <div><dt>自動補排</dt><dd>{plan.blanks} 格</dd></div>
                  <div><dt>本月可休</dt><dd>{view.daysOff} 天</dd></div>
                </dl>
                <Section title="每人本月休假天數">
                  <table className={styles.table}>
                    <thead><tr><th scope="col">人員</th><th scope="col" className={styles.wide}>可上班別</th><th scope="col">已保留</th><th scope="col">休假天數</th></tr></thead>
                    <tbody>{people.map((person) => <MonthRow key={person.employeeId} person={person} rule={view.setting.people.find((item) => item.employeeId === person.employeeId)}
                      row={plan.rows.get(person.employeeId)!} shifts={shifts} most={monthDates(month).length} least={plan.people.get(person.employeeId)!.off}
                      planned={plan.people.get(person.employeeId)!.dates > 0} days={daysFor(person.employeeId)}
                      change={(days) => changeDaysOff(person.employeeId, days)} />)}</tbody>
                  </table>
                </Section>
              </TabsPanel>
              <TabsPanel className={styles.panel} value="unit">
                {view.suggested && <Notice tone="info" more="儲存後才能開始排班"
                  text={view.known ? "以下依最近 6 個月的班表帶入，請確認。" : "最近 6 個月沒有已生效的班表。請填寫各時段需要人數，並選擇每人可上班別。"} />}
                <Section title="各時段需要人數" action={<Button className={buttons.basic} data-tone="neutral" disabled={draft.spans.length >= autoLimits.spans}
                  onClick={() => setSpan("new")}><Plus size={18} aria-hidden="true" /><span>新增時段</span></Button>}>
                  <div className={styles.scroll}>
                    <table className={`${styles.table} ${styles.needs}`}>
                      <thead><tr><th scope="col">時段</th>{needLabels.map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
                      <tbody>{daytimeFirst(draft.spans).map(([place, item]) => <tr key={`${item.start}-${item.end}`}>
                        <th scope="row"><button type="button" className={styles.span} aria-label={`修改時段 ${spanLabel(item)}`} onClick={() => setSpan(place)}>
                          {spanLabel(item)}<Pencil size={16} aria-hidden="true" /></button></th>
                        {item.need.map((need, day) => <td key={day}><Count label={`${spanLabel(item)} ${day < 7 ? `星期${needLabels[day]}` : "假日"}需要人數`}
                          value={Number.isNaN(need) ? null : need} max={autoLimits.need} change={(value) => setDraft({ ...draft, spans: draft.spans.map((old, index) =>
                            index === place ? { ...old, need: old.need.map((count, at) => at === day ? value ?? NaN : count) } : old) })} /></td>)}
                      </tr>)}</tbody>
                    </table>
                  </div>
                </Section>
                <Section title="班表規則">
                  <div className={styles.rules}>
                    <div><span>連續上班最多</span><Count label="連續上班最多幾天" value={draft.maxRun} min={1} max={autoLimits.run}
                      change={(maxRun) => setDraft({ ...draft, maxRun })} /><span>天</span></div>
                    <div><span>兩班之間至少休息</span><Count label="兩班之間至少休息幾小時" value={draft.restHours} max={autoLimits.restHours} step={0.5}
                      change={(restHours) => setDraft({ ...draft, restHours })} /><span>小時</span></div>
                  </div>
                </Section>
                <Section title="每人可上班別">
                  <div className={styles.scroll}>
                    <table className={`${styles.table} ${styles.people}`}>
                      <thead><tr><th scope="col">人員</th><th scope="col">排班方式</th><th scope="col">可上班別</th></tr></thead>
                      <tbody>{people.map((person) => <PersonRule key={person.employeeId} name={person.name} shifts={shifts}
                        rule={draft.people.find((item) => item.employeeId === person.employeeId)!} change={(rule) => setDraft({ ...draft,
                          people: draft.people.map((item) => item.employeeId === rule.employeeId ? rule : item) })} />)}</tbody>
                    </table>
                  </div>
                </Section>
              </TabsPanel>
            </>}
          </div>
          <footer className={styles.footer}>
            {tab === "unit" && (issue ? <Notice id={issueId} className={styles.issue} tone={dirty ? "error" : "info"} role={dirty ? "alert" : undefined} text={issue} />
              : choosing.length > 0 && <Notice className={styles.issue} tone="info"
                text={`尚未選可上班別：${choosing.slice(0, 3).join("、")}${choosing.length > 3 ? `等 ${choosing.length} 人` : ""}。`} />)}
            {pending === "run" && <Progress className={styles.progress} value={null}>
              <ProgressLabel>排班計算中，約需 10 秒</ProgressLabel>
              <ProgressTrack className={styles.track}><ProgressIndicator className={styles.indicator} /></ProgressTrack>
            </Progress>}
            <Button className={buttons.basic} data-tone="neutral" disabled={pending !== undefined} onClick={leave}>
              <X size={17} aria-hidden="true" /><span>取消</span></Button>
            {tab === "month"
              ? <Button className={buttons.basic} data-tone="primary" data-fill="" disabled={!plan?.blanks || pending !== undefined || notReady !== undefined}
                focusableWhenDisabled onClick={run}><WandSparkles size={18} aria-hidden="true" /><span>{pending === "run" ? "排班中…" : "開始排班"}</span></Button>
              : <Button className={buttons.basic} data-tone="primary" data-fill="" disabled={pending !== undefined || issue !== undefined || (!dirty && !view?.suggested)}
                focusableWhenDisabled onClick={save}><Check size={18} aria-hidden="true" /><span>{pending === "save" ? "儲存中…" : "儲存設定"}</span></Button>}
          </footer>
        </Tabs>
        {span !== undefined && draft && <SpanDialog span={span === "new" ? undefined : draft.spans[span]} shifts={shifts}
          others={draft.spans.filter((_, index) => index !== span)} close={() => setSpan(undefined)} apply={(next) => {
            const others = draft.spans.filter((_, index) => index !== span)
            setDraft({ ...draft, spans: next ? [...others, next].sort((first, second) => first.start - second.start) : others })
            setSpan(undefined)
          }} />}
        <AlertDialog open={asking} onOpenChange={(open, details) => {
          if (open) return
          setAsking(false)
          if (details.returnValue === "discard") close()
        }}>
          <AlertDialogContent className={`${draftStyles.dialog} ${draftStyles.summaryDialog}`}>
            <ConfirmHead alert icon={TriangleAlert} message={{ tone: "bad", title: "放棄未儲存的單位設定？", text: <p>這次修改的設定<strong>不會保留</strong>。</p> }} />
            <div className={draftStyles.actions}>
              <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="neutral">繼續編輯</AlertDialogClose>
              <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="danger" value="discard">放棄變更</AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  )
}

/** What a run would keep and fill: the sheet on screen without the cells an earlier run filled and nobody changed since. */
function monthPlan(work: SheetWork, view: AutoView) {
  const { sheet } = work
  const known = work.filled ?? filledCells(view.filled)
  const cleared = refillable(work.edits, known, view.setting, sheet.shifts)
  const edits = withEdits(work.edits, work.base, cleared.map((cell) => ({ ...cell, entry: work.base.get(cell.employeeId)?.get(cell.date) ?? null })))
  const rows = new Map<number, SheetRow>(sheet.people.map(({ employeeId: id }) => [id, editedRow(work.base.get(id), edits.get(id))]))
  const blanks = [...blanksToFill(sheet, rows, view.setting, view.employment).values()].reduce((total, dates) => total + dates.length, 0)
  const days = monthDates(sheet.month).length
  const people = new Map(sheet.people.map(({ employeeId: id }) => {
    const dates = plannable(sheet, view.employment, id).length
    return [id, { dates, off: plainDaysOff(rows.get(id)), suggested: suggestedDaysOff(view.daysOff, dates, days) }]
  }))
  return { known, cleared, edits, rows, blanks, people, kept: [...rows.values()].reduce((total, row) => total + row.size, 0) }
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className={styles.section}><header><h3>{title}</h3>{action}</header>{children}</section>
}

function Count({ label, value, min = 0, max, step = 1, change }: {
  label: string
  value: number | null
  min?: number
  max: number
  step?: number
  change(value: number | null): void
}) {
  return (
    <NumberInput className={styles.count} locale="zh-TW" value={value} min={min} max={max} step={step} format={{ maximumFractionDigits: 1 }} onValueChange={change}>
      <NumberInputGroup className={styles.countGroup}><NumberControl className={styles.countInput} aria-label={label} aria-invalid={value === null || undefined} aria-describedby={value === null ? issueId : undefined} /></NumberInputGroup>
    </NumberInput>
  )
}

function MonthRow({ person, rule, row, shifts, least, most, planned, days, change }: {
  person: SheetPerson
  rule: AutoPerson | undefined
  row: SheetRow
  shifts: RosterShiftType[]
  /** Days off on the sheet already. */
  least: number
  most: number
  /** Whether they are there at all this month. */
  planned: boolean
  days: number
  change(days: number): void
}) {
  const kept = new Map<string, number>()
  let worked = 0
  for (const entry of row.values()) {
    if (entry.kind === "off") kept.set(entry.code, (kept.get(entry.code) ?? 0) + 1)
    else worked += 1
  }
  const typeOf = (code: string, kind: "work" | "off") => shifts.find((shift) => shift.code === code && shift.kind === kind)
  const chip = (code: string, kind: "work" | "off") => {
    const type = typeOf(code, kind)
    return <ShiftChip tone={type ? typeTone(type) : "off"}>{shiftBadge({ code }, false)}</ShiftChip>
  }
  const codes = rule?.mode === "skip" ? [] : rule?.codes ?? []
  const fills = rule !== undefined && planned && autoPlans({ people: [rule] }, person.employeeId)
  return (
    <tr>
      <th scope="row">{person.name}</th>
      <td className={styles.wide}><span className={styles.chips}>{codes.length ? codes.map((code) => <span key={code}>{chip(code, "work")}</span>) : "—"}</span></td>
      <td><span className={styles.kept}>
        {[...kept].map(([code, count]) => <span key={code}>{chip(code, "off")}<span className="sr-only">{typeOf(code, "off")?.name}</span>{count} 天</span>)}
        {worked > 0 && <span>上班 {worked} 天</span>}{!row.size && "—"}</span></td>
      <td>{!fills ? <span className={styles.note}>{!planned ? "整月不在班" : rule?.mode === "skip" ? autoModeLabels.skip : "未設可上班別"}</span>
        : rule.mode === "fixed" ? <span className={styles.note}>依固定班</span>
          : <NumberInput className={styles.stepper} locale="zh-TW" value={days} min={least} max={most} onValueChange={(value) => { if (value !== null) change(value) }}>
            <NumberInputGroup className={styles.stepperGroup}>
              <NumberInputDecrement className={styles.step} aria-label={`${person.name}減少 1 天`}><Minus size={18} aria-hidden="true" /></NumberInputDecrement>
              <NumberControl className={styles.stepperInput} aria-label={`${person.name}本月休假天數`} />
              <NumberInputIncrement className={styles.step} aria-label={`${person.name}增加 1 天`}><Plus size={18} aria-hidden="true" /></NumberInputIncrement>
            </NumberInputGroup>
          </NumberInput>}</td>
    </tr>
  )
}

const modes = (Object.keys(autoModeLabels) as AutoMode[]).map((value) => ({ value, label: autoModeLabels[value] }))

function PersonRule({ name, rule, shifts, change }: { name: string; rule: AutoPerson; shifts: RosterShiftType[]; change(rule: AutoPerson): void }) {
  const codes = autoShifts(shifts).map((shift) => shift.code)
  return (
    <tr>
      <th scope="row">{name}</th>
      <td><Select items={modes} value={rule.mode} presentation="popover" onValueChange={(mode) => {
        if (mode) change({ ...rule, mode: mode as AutoMode, codes: mode === "fixed" ? rule.codes.slice(0, 1) : rule.codes })
      }}>
        <SelectLabel className="sr-only">{name}的排班方式</SelectLabel>
        <SelectTrigger className={`${panel.trigger} ${styles.mode}`}><SelectValue className={panel.triggerValue} /><ChevronDown className={panel.chevron} size={16} aria-hidden="true" /></SelectTrigger>
        <SelectContent className={panel.options} sideOffset={4} collisionPadding={12}>{modes.map((mode) =>
          <SelectItem className={panel.option} key={mode.value} value={mode.value}><span className={panel.value}>{mode.label}</span>
            <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator></SelectItem>)}</SelectContent>
      </Select></td>
      <td>{rule.mode === "skip" ? <span className={styles.note}>保持原樣</span>
        : <ToggleGroup className={styles.codes} multiple={rule.mode === "rotate"} aria-label={`${name}的可上班別`} value={rule.codes} onValueChange={(next: string[]) => change({ ...rule, codes: next })}>
          {codes.map((code) => <Toggle className={`${chips.chip} ${styles.code}`} key={code} value={code}
            data-tone={rule.codes.includes(code) ? typeTone(shifts.find((shift) => shift.code === code && shift.kind === "work")!) : undefined}>{code}</Toggle>)}
        </ToggleGroup>}</td>
    </tr>
  )
}

/** The times of a span: a new one, or one of the unit's to change or take out. */
function SpanDialog({ span, others, shifts, apply, close }: {
  span: AutoSpan | undefined
  others: AutoSpan[]
  shifts: RosterShiftType[]
  apply(span: AutoSpan | null): void
  close(): void
}) {
  const [start, setStart] = useState<number | null>(span?.start ?? null)
  const [end, setEnd] = useState<number | null>(span?.end ?? null)
  const times = useMemo(() => {
    const found = new Set(Array.from({ length: 49 }, (_, index) => index * 30))
    for (const { ranges } of autoShifts(shifts)) for (const range of ranges) for (const minute of [range.start, range.end]) found.add(minute % dayMinutes)
    for (const minute of [span?.start, span?.end]) if (minute !== undefined) found.add(minute)
    return [...found].sort((first, second) => first - second)
  }, [shifts, span])
  const issue = start === null || end === null ? undefined : start >= end ? "結束時間須晚於開始時間。"
    : others.some((other) => start < other.end && other.start < end) ? "和其他時段重疊。請調整時間。" : undefined
  const field = (label: string, value: number | null, minutes: number[], change: (value: number) => void) => (
    <Select items={minutes.map((minute) => ({ value: String(minute), label: clock(minute) }))} value={value === null ? null : String(value)} presentation="popover"
      onValueChange={(next) => { if (next !== null) change(Number(next)) }}>
      <div className={styles.time}>
        <SelectLabel className={panel.label}>{label}<span className="required-mark" aria-hidden="true">*</span></SelectLabel>
        <SelectTrigger className={panel.trigger} aria-invalid={issue !== undefined || undefined}><SelectValue className={panel.triggerValue} placeholder="選擇時間" />
          <ChevronDown className={panel.chevron} size={16} aria-hidden="true" /></SelectTrigger>
      </div>
      <SelectContent className={panel.options} sideOffset={4} collisionPadding={12}>{minutes.map((minute) =>
        <SelectItem className={panel.option} key={minute} value={String(minute)}><span className={panel.value}>{clock(minute)}</span>
          <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator></SelectItem>)}</SelectContent>
    </Select>
  )
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent className={`${draftStyles.dialog} ${styles.spanDialog}`} initialFocus="content">
        <DialogTitle className={draftStyles.dialogTitle}>{span ? "修改時段" : "新增時段"}</DialogTitle>
        <div className={styles.times}>
          {field("開始時間", start, times.filter((minute) => minute < dayMinutes), setStart)}
          {field("結束時間", end, times.filter((minute) => minute > 0), setEnd)}
        </div>
        {issue && <Notice tone="error" role="alert" text={issue} />}
        <div className={styles.spanActions}>
          {span && others.length > 0 && <Button className={buttons.basic} data-tone="danger" onClick={() => apply(null)}><Trash2 size={17} aria-hidden="true" /><span>刪除時段</span></Button>}
          <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral"><X size={17} aria-hidden="true" /><span>取消</span></DialogClose>
          <Button className={buttons.basic} data-tone="primary" data-fill="" disabled={start === null || end === null || issue !== undefined} focusableWhenDisabled
            onClick={() => apply({ start: start!, end: end!, need: span?.need ?? needLabels.map(() => 0) })}><Check size={17} aria-hidden="true" /><span>套用</span></Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
