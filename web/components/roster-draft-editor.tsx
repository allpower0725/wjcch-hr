"use client"

import { Fragment, useId, useMemo, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Input } from "@ui-sdk/react/input"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectItemIndicator, SelectLabel, SelectTrigger, SelectValue } from "@ui-sdk/react/select"
import { ArrowLeftRight, ArrowRight, CalendarClock, CalendarDays, CalendarPlus, Check, ChevronDown, ChevronLeft, ChevronRight,
  CircleAlert, Eraser, Pencil, Plus, RotateCcw, Save, Trash2, X } from "lucide-react"
import type { RosterPerson, RosterUnit } from "../lib/roster-db"
import type { ApprovalState } from "../lib/roster-approval"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { rosterAttention, type RosterAttention } from "../lib/attention-items"
import {
  dateWeekday, dayMinutes, durationLabel, groupRosterDays, monthDates, offsetDate, offsetMonth,
  presetSegments, rangeLabel, rosterAllowanceNote, rosterDateLabel, rosterEntrySummary, rosterHours, rosterShiftChoices,
  rosterShiftTitle, segmentRanges, shortRosterDate, workWindow, type RosterView,
} from "../lib/roster-calendar"
import { rosterNoteLimit, rosterSegmentIssue, validRosterDate, validRosterMonth, type RosterDraft, type RosterEntry,
  type RosterSegment, type RosterShiftType } from "../lib/roster-draft"
import { longLeaveLabel, longLeaveOn, mergeLongLeaves, workedDays } from "../lib/long-leave"
import { mergeUnitDays, ownDayLabel, ownFirst, rosterMemberStatusLabel, shiftBadge, workingCount, type RosterUnitView } from "../lib/roster-view"
import { AttentionItem, AttentionList } from "./attention-items"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { useRosterIdentity } from "./admin-identity-controls"
import { RosterApprovalFooter, rosterApprovalHeading } from "./roster-approval-actions"
import { RosterDateDetails, RosterMonthlyHours, RosterOwnLegend, RosterTimeTrack, RosterWeek, RosterWeekNav } from "./roster-overview"
import { RosterUnitSelect } from "./roster-unit-select"
import { TimeFields } from "./shift-segment-fields"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-draft.module.css"

gsap.registerPlugin(useGSAP)

type BatchMode = "add" | "delete"
const blankSegment: RosterSegment = { start: "", end: "", startNextDay: false, endNextDay: false }
const emptyDraft: RosterDraft = { revision: 0, days: [], shifts: [] }

export function RosterDraftEditor({ unit, units, month, today, back, people, viewerId, draft, approval, approvalError,
  initialView, initialDate, initialPerson, readsUnit, unitView, attention }: {
  unit: RosterUnit
  units: RosterUnit[]
  month: string
  today: string
  back: ReactNode
  people: RosterPerson[]
  viewerId: number
  draft?: RosterDraft
  approval?: ApprovalState
  approvalError?: string
  initialView: RosterView
  initialDate: string
  initialPerson?: number
  /** Whether colleagues come from the read-only unit view, for people who edit only themselves. */
  readsUnit: boolean
  unitView?: RosterUnitView
  /** 待處理事項: the viewer's own rosters not sent yet or returned, whichever unit and month are shown. */
  attention: RosterAttention[]
}) {
  const router = useRouter()
  const rosterIdentity = useRosterIdentity()
  const [monthPending, startMonthNavigation] = useTransition()
  const [employeeId, setEmployeeId] = useState(() =>
    people.find((person) => person.employeeId === initialPerson)?.employeeId ??
    people.find((person) => person.employeeId === viewerId)?.employeeId ?? people[0]?.employeeId,
  )
  const [view, setView] = useState<RosterView>(initialView)
  const [activeDate, setActiveDate] = useState(initialDate)
  const [monthInput, setMonthInput] = useState(month)
  const [monthIssue, setMonthIssue] = useState("")
  const [batch, setBatch] = useState<BatchMode | null>(null)
  // Picking the dates of a batch needs the month; the week comes back once the batch ends.
  const [resumeWeek, setResumeWeek] = useState(false)
  const [batchDates, setBatchDates] = useState<string[]>([])
  const [editorDates, setEditorDates] = useState<string[]>([])
  const [current, setCurrent] = useState(draft ?? emptyDraft)
  const [sourceDraft, setSourceDraft] = useState(draft)
  const [dirty, setDirty] = useState(false)
  const [writeMessage, setWriteMessage] = useState<string>()
  const writeInFlight = useRef(false)
  const [dismissMessage, setDismissMessage] = useState("")
  const [status, setStatus] = useState("")
  const employee = people.find((person) => person.employeeId === employeeId)
  const memberApproval = employee && approval?.members?.[employee.employeeId]
  const saving = writeMessage !== undefined
  const grouped = useMemo(() => groupRosterDays(current.days), [current.days])
  const editableIds = useMemo(() => people.map((person) => person.employeeId), [people])
  // The calendar always shows the whole unit with the viewer first; colleagues the viewer cannot edit come from the
  // read-only unit view, and own days keep notes and the latest saves.
  const overviewPeople = useMemo(() => ownFirst(unitView?.people ?? people, viewerId), [unitView, people, viewerId])
  const viewerShown = overviewPeople.some((person) => person.employeeId === viewerId)
  const overviewGrouped = useMemo(() => groupRosterDays(mergeUnitDays(current.days, unitView?.days, editableIds)),
    [current.days, unitView, editableIds])
  // The type of a 長假 comes only for people whose roster the viewer may see in full; the unit view names just the days.
  const longLeaves = useMemo(() => mergeLongLeaves(Object.values(approval?.members ?? {}).flatMap((member) => member.longLeaves ?? []),
    unitView?.longLeaves), [approval, unitView])
  const overviewWorked = useMemo(() => workedDays(overviewGrouped, longLeaves), [overviewGrouped, longLeaves])
  const personDays = employee ? grouped.get(employee.employeeId) : undefined
  const monthDays = monthDates(month)
  const canEdit = (id: number) => Boolean(draft && approval?.members?.[id]?.canEdit)
  const editable = employee !== undefined && canEdit(employee.employeeId)
  const weekly = view === "week"
  const initialShift = batch ? undefined : personDays?.get(editorDates[0])
  const awayOn = (date: string) => longLeaveOn(longLeaves, employee?.employeeId, date)
  const awayDates = monthDays.filter(awayOn)
  const awayFilled = awayDates.filter((date) => personDays?.has(date))
  const awayNames = [...new Set(awayDates.map((date) => longLeaveLabel(awayOn(date)!)))].join("、")
  const filled = current.days.filter((day) => day.date.startsWith(month + "-") && day.employeeId === employeeId).length

  if (sourceDraft !== draft) {
    setSourceDraft(draft)
    setCurrent(draft ?? emptyDraft)
  }

  function startBatch(kind: BatchMode) {
    setResumeWeek(weekly)
    setView("month")
    setBatch(kind)
    setStatus("")
  }

  function stopBatch() {
    if (resumeWeek) setView("week")
    setResumeWeek(false)
    setBatch(null)
    setBatchDates([])
  }

  function loadMonth(date: string, person = employeeId) {
    const query = new URLSearchParams({
      unit: String(unit.id), view: resumeWeek ? "week" : view, month: date.slice(0, 7), date,
    })
    if (person) query.set("person", String(person))
    startMonthNavigation(() => router.push(`/roster?${query}`, { scroll: false }))
  }

  /** Brings where the shown roster stands and is sent into view, for the person it waits on. */
  function showApproval(person: number) {
    if (batch) stopBatch()
    setEmployeeId(person)
    requestAnimationFrame(() => document.getElementById(rosterApprovalHeading)?.focus())
  }

  function navigate(date: string) {
    if (monthPending || !validRosterDate(date)) return
    if (date.startsWith(month + "-")) setActiveDate(date)
    else loadMonth(date)
  }

  function changeView(value: string | null) {
    if (monthPending || value === view || (value !== "month" && value !== "week")) return
    stopBatch()
    setStatus("")
    setView(value)
  }

  function changeMonth(target: string) {
    if (monthPending) return
    if (!validRosterMonth(target)) {
      setMonthIssue("請輸入有效的班表月份，例如 2026-11。")
      return
    }
    const dates = monthDates(target)
    setMonthIssue("")
    navigate(dates[Math.min(Number(activeDate.slice(8)), dates.length) - 1])
  }

  function openEditor(dates: string[]) {
    setEditorDates(dates)
    setDirty(false)
    setDismissMessage("")
    setStatus("")
  }

  function calendarChanged(value: string | string[] | null) {
    if (monthPending) return
    if (!batch) {
      // Pressing the selected date again would clear it; here it opens that day like any other date.
      const date = typeof value === "string" ? value : activeDate
      if (!date.startsWith(month + "-")) return
      if (employee) editDay(employee.employeeId, date)
      else setActiveDate(date)
      return
    }
    setBatchDates(Array.isArray(value) ? value.filter((date) =>
      date.startsWith(month + "-") && (batch === "delete" ? personDays?.has(date) : !awayOn(date)),
    ) : [])
  }

  /** Shows someone's day as the one being scheduled, and opens it where their roster can still be changed. */
  function editDay(person: number, date: string) {
    if (monthPending || batch) return
    setEmployeeId(person)
    setActiveDate(date)
    setStatus("")
    if (!canEdit(person)) return
    if (longLeaveOn(longLeaves, person, date) && !grouped.get(person)?.has(date)) {
      setStatus(`${rosterDateLabel(date)}已核准長假，不能排班。`)
    } else openEditor([date])
  }

  /** What pressing someone's cell in the week does. Drafts load a month at a time, so a neighbouring month opens first. */
  function weekCellAction({ employeeId: person }: { employeeId: number }, date: string) {
    if (!draft || !editableIds.includes(person) || !validRosterDate(date)) return undefined
    if (!date.startsWith(month + "-")) {
      return { label: `切換到 ${Number(date.slice(5, 7))} 月`, run: () => { if (!monthPending) loadMonth(date, person) } }
    }
    const filledIn = grouped.get(person)?.has(date)
    if (!canEdit(person) || (longLeaveOn(longLeaves, person, date) && !filledIn)) return undefined
    return { label: filledIn ? "編輯班次" : "新增班次", run: () => editDay(person, date) }
  }

  async function persist(entry: RosterEntry | null, dates: string[]) {
    if (writeInFlight.current) return "正在處理班次，請稍候。"
    if (!employee || !dates.length) return "請先選擇人員和日期。"
    if (!editable) return "這份班表目前無法編輯，請重新載入。"
    writeInFlight.current = true
    setWriteMessage(entry ? "正在儲存班次…" : "正在刪除班次…")
    setStatus("")
    try {
      const response = await fetch("/api/roster/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json", [rosterIdentityHeader]: rosterIdentity },
        body: JSON.stringify({ unitId: unit.id, employeeId: employee.employeeId, month, dates, revision: current.revision, entry }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "暫時無法儲存班次，請稍後再試。")
      setCurrent((saved) => ({
        ...saved,
        revision: result.revision,
        days: saved.days.filter((day) => day.employeeId !== employee.employeeId || !dates.includes(day.date))
          .concat(entry ? dates.map((date) => ({ ...entry, date, employeeId: employee.employeeId })) : []),
      }))
      setStatus(entry ? `已儲存 ${dates.length} 日班次。` : `已將 ${dates.length} 日清為未排。`)
    } catch (error) {
      return error instanceof Error ? error.message : "暫時無法儲存班次，請稍後再試。"
    } finally {
      writeInFlight.current = false
      setWriteMessage(undefined)
    }
  }

  /** The next day of the month that can take a shift; 長假 days are passed over. */
  const nextEditable = (date: string) => monthDays.find((day) => day > date && !awayOn(day))

  async function saveFromEditor(entry: RosterEntry | null, next: boolean, overwrite: boolean) {
    const targets = batch === "add" && !overwrite ? editorDates.filter((date) => !personDays?.has(date)) : editorDates
    if (!targets.length) return "選取的日期都已排班。若要替換，請勾選「覆蓋已排的日期」。"
    const issue = await persist(entry, targets)
    if (issue) return issue
    const skipped = editorDates.length - targets.length
    if (skipped) setStatus(`已儲存 ${targets.length} 日班次，保留 ${skipped} 日原班次。`)
    const tomorrow = nextEditable(editorDates[0])
    if (next && !batch && tomorrow) {
      setActiveDate(tomorrow)
      setEditorDates([tomorrow])
      setDirty(false)
      setDismissMessage("")
    } else {
      setEditorDates([])
      if (batch) stopBatch()
    }
  }

  const monthPrevious = offsetMonth(month, -1)
  const monthNext = offsetMonth(month, 1)

  return (
    <>
      <LoadingFeedback message={writeMessage ?? (monthPending ? "正在載入班表…" : undefined)} />
      <header className={panel.pageHeader} inert={saving}>
        {back}
        <h1 className={panel.title}>班表編輯</h1>
        {draft && <RosterMonthlyHours month={month} unitName={unit.name} people={people} days={grouped} />}
      </header>
      {attention.length > 0 && <div className={styles.attention} inert={saving}>
        <AttentionList>
          {attention.map((item) => {
            const { title, status: label, due } = rosterAttention(item)
            const query = new URLSearchParams({ month: item.month, person: String(item.employeeId) })
            if (units.some((option) => option.id === item.unitId)) query.set("unit", String(item.unitId))
            const here = item.month === month && item.unitId === unit.id
            const go = <><ArrowRight size={18} aria-hidden="true" /><span>前往</span></>
            return (
              <AttentionItem key={item.month} icon={CalendarClock} title={title} meta={due || undefined} reason={item.reason}
                badges={[{ label, tone: item.status === "returned" ? "issue" : "notice" }]}
                action={here
                  ? <Button className={buttons.basic} data-tone="primary" aria-label={`前往${title}`}
                    onClick={() => showApproval(item.employeeId)}>{go}</Button>
                  : <Button className={buttons.basic} data-tone="primary" aria-label={`前往${title}`}
                    render={<PortalLink href={`/roster?${query}`} />}>{go}</Button>} />
            )
          })}
        </AttentionList>
      </div>}
      <div className={styles.controls} inert={saving}>
        <div className={styles.unitControl}>
          <RosterUnitSelect units={units} selectedId={unit.id} month={month} date={activeDate} view={resumeWeek ? "week" : view} />
        </div>
        <div className={styles.personControl}>
          <Select items={people.map((person) => ({ value: String(person.employeeId), label: `${person.name} · ${person.employeeNo}` }))}
            value={employee ? String(employee.employeeId) : null} presentation="auto" onValueChange={(value) => {
              if (!value) return
              setEmployeeId(Number(value))
              stopBatch()
              setStatus("")
            }}>
            <SelectLabel className={panel.label}>排班人員</SelectLabel>
            <SelectTrigger className={panel.trigger}>
              <SelectValue className={panel.triggerValue} /><ChevronDown className={panel.chevron} size={16} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent className={panel.options} sideOffset={8} collisionPadding={12}>
              {people.map((person) => (
                <SelectItem key={person.employeeId} value={String(person.employeeId)} className={panel.option}>
                  <span>{person.name} · {person.employeeNo}</span>
                  <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {editable && <div className={styles.batchTools}>
          {batch ? <Button className={styles.secondary} onClick={stopBatch}>結束批次{batch === "add" ? "新增" : "刪除"}</Button> : <>
            <BatchGuide kind="add" start={() => startBatch("add")} />
            <BatchGuide kind="delete" start={() => startBatch("delete")} />
          </>}
        </div>}
      </div>
      <div className={styles.surface} data-view={view} aria-busy={monthPending || saving} inert={saving}>
        <section className={panel.panel} aria-label="選擇排班日期">
          <div className={`${styles.toolbar} ${styles.periodToolbar}`}>
            <Field className={styles.monthField}>
              <FieldLabel className="sr-only">班表月份</FieldLabel>
              <div className={styles.monthNav}>
                <Button className={styles.navButton} aria-label="上個月" disabled={monthPending || !validRosterMonth(monthPrevious)}
                  focusableWhenDisabled={monthPending}
                  onClick={() => changeMonth(monthPrevious)}><ChevronLeft size={20} aria-hidden="true" /></Button>
                <Input className={styles.monthInput} type="month" name="month" min="1000-01" max="9999-12"
                  value={monthInput} readOnly={monthPending} placeholder="YYYY-MM" aria-invalid={Boolean(monthIssue)}
                  aria-describedby={monthIssue ? "roster-month-error" : undefined}
                  onChange={(event) => {
                    const input = event.currentTarget
                    setMonthInput(input.value)
                    if (input.type === "month" && validRosterMonth(input.value)) changeMonth(input.value)
                  }}
                  onBlur={(event) => {
                    const input = event.currentTarget
                    if ((input.type === "text" && input.value !== month) || !validRosterMonth(input.value)) changeMonth(input.value)
                  }}
                  onKeyDown={(event) => { if (event.key === "Enter" && event.currentTarget.type === "text") changeMonth(event.currentTarget.value) }} />
                <Button className={styles.navButton} aria-label="下個月" disabled={monthPending || !validRosterMonth(monthNext)}
                  focusableWhenDisabled={monthPending}
                  onClick={() => changeMonth(monthNext)}><ChevronRight size={20} aria-hidden="true" /></Button>
              </div>
            </Field>
            {weekly && <RosterWeekNav date={activeDate} navigationPending={monthPending} selectDate={navigate} />}
            <SegmentedControl className={`${styles.switch} ${styles.periodSwitch}`} aria-label="行事曆期間"
              value={view} onValueChange={changeView}>
              <SegmentedControlItem value="month">月</SegmentedControlItem>
              <SegmentedControlItem value="week">週</SegmentedControlItem>
            </SegmentedControl>
            <Button className={`${styles.navButton} ${styles.periodToggle}`}
              aria-label={weekly ? "目前為週檢視，切換為月檢視" : "目前為月檢視，切換為週檢視"}
              onClick={() => changeView(weekly ? "month" : "week")}>
              {weekly ? "週" : "月"}<ArrowLeftRight size={14} aria-hidden="true" />
            </Button>
            {monthIssue && <p id="roster-month-error" className={`notice error ${styles.monthIssue}`} role="alert">{monthIssue}</p>}
          </div>
          <p className={styles.personProgress}>{draft
            ? `${employee && people.length > 1 ? `${employee.name} ` : ""}${filled}/${monthDays.length} 日已填${batch ? "" : !editable ? " · 唯讀" : weekly ? " · 可編輯" : " · 點日期編輯"}`
            : "草稿儲存尚未啟用"}</p>
          {awayDates.length > 0 && <p className={styles.awayNote} data-conflict={editable && awayFilled.length > 0 ? "" : undefined}>
            {awayDates.length === monthDays.length ? `整個月都是${awayNames}，不需排班。`
              : `${awayNames}共 ${awayDates.length} 天，不能排班。`}
            {editable && awayFilled.length > 0 && `${awayFilled.map(shortRosterDate).join("、")} 已排班，請清除後再送出。`}</p>}
          {readsUnit && !unitView && <p className="notice error">暫時無法讀取單位班表，目前只顯示自己的班表。</p>}
          {weekly ? <RosterWeek date={activeDate} today={today} people={overviewPeople} days={overviewGrouped} shifts={current.shifts}
            navigationPending={monthPending} selectDate={navigate} ownId={viewerId} selectedId={employee?.employeeId}
            longLeaves={longLeaves} cellAction={weekCellAction} /> : (
            <Calendar key={batch ?? "single"} mode={batch ? "multiple" : "single"} month={month} today={today}
              value={batch ? batchDates : activeDate} locale="zh-TW" weekdayFormat="narrow" showOutsideDays={false} deselectable
              unavailable={batch === "delete" ? monthDays.filter((date) => !personDays?.has(date)) : batch === "add" ? awayDates : undefined}
              onValueChange={calendarChanged}>
              <CalendarGrid className={styles.calendar} aria-label={`${month} 班表`}>
                <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
                <CalendarWeeks>{(cell) => {
                  const entry = personDays?.get(cell.date)
                  const count = workingCount(overviewPeople, overviewWorked, cell.date)
                  const lanes = overviewPeople.map((person) => ({
                    own: person.employeeId === viewerId,
                    slots: workWindow(overviewWorked.get(person.employeeId), cell.date, 0, dayMinutes),
                  })).filter((lane) => lane.slots.length)
                  const away = awayOn(cell.date)
                  const badge = shiftBadge(entry, editable)
                  const picked = employee && `${employee.name} ${away
                    ? `${longLeaveLabel(away)}${entry ? `，已排 ${rosterEntrySummary(entry, current.shifts)}，請清除` : ""}`
                    : `${rosterEntrySummary(entry, current.shifts)}${entry && entry.effective !== true ? "（尚未生效）" : ""}`}，`
                  const self = viewerShown && viewerId !== employee?.employeeId
                    ? `${ownDayLabel(overviewGrouped.get(viewerId)?.get(cell.date), true, longLeaveOn(longLeaves, viewerId, cell.date))}，` : ""
                  return (
                    <CalendarDay value={cell.date} className={styles.day} data-weekend={dateWeekday(cell.date) % 6 === 0}
                      aria-label={`${rosterDateLabel(cell.date)}，${draft ? `${picked ?? ""}${self}${count}/${overviewPeople.length} 人上班` : "草稿尚未啟用"}`}>
                      <span className={styles.dayContent}>
                        <span className={styles.dateNumber}>{Number(cell.date.slice(8))}</span>
                        {away && <span className={styles.dayBadge} data-kind="off" data-shift="L">假</span>}
                        {badge && (!away || entry) && <span className={styles.dayBadge} data-kind={entry?.kind ?? "empty"} data-shift={entry?.code}>
                          {badge}</span>}
                        <span className={styles.dayCount} data-filled={count > 0}>
                          {draft ? <>{count}<span className={styles.dayCountTotal}>/{overviewPeople.length}</span></> : "—"}
                        </span>
                        <span className={styles.dayTracks} aria-hidden="true">
                          {lanes.slice(0, 4).map((lane, index) =>
                            <RosterTimeTrack key={index} slots={lane.slots} start={0} end={dayMinutes} showEffect own={lane.own} />,
                          )}
                        </span>
                      </span>
                    </CalendarDay>
                  )
                }}</CalendarWeeks>
              </CalendarGrid>
            </Calendar>
          )}
          {!weekly && draft && <RosterOwnLegend own={viewerShown} showEffect />}
          {batch && (
            <div className={styles.batchPanel}>
              <p>{batch === "add" ? "選日期套用同一班次。已排日期預設保留。" : "選取有排班記錄的日期，確認後清為未排。"}</p>
              <div className={styles.actionRow}>
                <Button className={batch === "add" ? buttons.basic : undefined} data-tone="neutral" onClick={() => setBatchDates(monthDays.filter((date) =>
                  batch === "add" ? dateWeekday(date) >= 1 && dateWeekday(date) <= 5 && !awayOn(date) : personDays?.has(date),
                ))}><CalendarDays size={17} aria-hidden="true" /><span>{batch === "add" ? "選取週間" : "選取已排"}</span></Button>
                <Button className={batch === "add" ? buttons.basic : undefined} data-tone="neutral" disabled={!batchDates.length} onClick={() => setBatchDates([])}>
                  <Eraser size={17} aria-hidden="true" /><span>清除選取</span>
                </Button>
                {batch === "add" ? <Button className={buttons.basic} data-tone="primary" disabled={!batchDates.length} onClick={() => openEditor(batchDates)}>
                  <CalendarPlus size={17} aria-hidden="true" /><span>設定班次（{batchDates.length} 日）</span>
                </Button> : <AlertDialog onOpenChange={(open, details) => {
                  if (!open && details.returnValue === "confirm") {
                    void persist(null, batchDates).then((problem) => {
                      if (problem) setStatus(problem)
                      else stopBatch()
                    })
                  }
                }}>
                  <AlertDialogTrigger render={<Button />} data-tone="danger" disabled={saving || !batchDates.length}>
                    <Trash2 size={17} aria-hidden="true" /><span>刪除所選（{batchDates.length} 日）</span>
                  </AlertDialogTrigger>
                  <AlertDialogContent className={`${styles.dialog} ${styles.summaryDialog}`}>
                    <AlertDialogTitle className={styles.dialogTitle}>確認批次刪除</AlertDialogTitle>
                    <AlertDialogDescription className={styles.description}>
                      {employee?.name}的 {batchDates.length} 筆記錄會清為未排。
                    </AlertDialogDescription>
                    <p>{batchDates.map(shortRosterDate).join("、")}</p>
                    <div className={styles.actions}>
                      <AlertDialogClose className={styles.cancel}>取消</AlertDialogClose>
                      <AlertDialogClose className={styles.danger} value="confirm">確認刪除</AlertDialogClose>
                    </div>
                  </AlertDialogContent>
                </AlertDialog>}
              </div>
            </div>
          )}
          <p className={styles.saveStatus} role="status" aria-atomic="true">{status}</p>
        </section>
        <RosterDateDetails date={activeDate} people={overviewPeople} days={overviewGrouped} shifts={current.shifts}
          weekly={weekly} draftAvailable={!!draft} showEffect viewerId={viewerId} ownId={viewerId} longLeaves={longLeaves}
          countText={draft ? `${workingCount(overviewPeople, overviewWorked, activeDate)}/${overviewPeople.length} 人上班` : undefined}
          personStatus={(person) => {
            const member = approval?.members?.[person.employeeId]
            return member ? rosterMemberStatusLabel(member.status) : undefined
          }}
          personAction={(person) => {
            const action = batch ? undefined : weekCellAction(person, activeDate)
            if (!action) return undefined
            const Icon = grouped.get(person.employeeId)?.has(activeDate) ? Pencil : Plus
            return <Button className={`${buttons.basic} ${styles.dayAction}`} data-tone="neutral" onClick={action.run}
              aria-label={`${person.name} ${rosterDateLabel(activeDate)}，${action.label}`}>
              <Icon size={17} aria-hidden="true" /><span>{Icon === Plus ? "新增" : "編輯"}</span></Button>
          }} />
      </div>
      {approval && employee && memberApproval && <RosterApprovalFooter key={employee.employeeId}
        approval={approval} member={memberApproval} unitId={unit.id} employeeId={employee.employeeId} employeeName={employee.name}
        month={month} revision={current.revision} hasEntries={filled > 0} disabled={monthPending || saving || batch !== null} />}
      {approvalError && <p className="notice error" role="alert">{approvalError}</p>}
      <Dialog open={editorDates.length > 0} presentation="auto" dismissible={!dirty && !saving}
        onDismissAttempt={() => {
          if (!saving) setDismissMessage("有未儲存的變更。請儲存，或使用「放棄變更」。")
        }}
        onOpenChange={(open) => { if (!open && !saving) setEditorDates([]) }}>
        <DialogContent className={styles.dialog}>
          <div className={styles.dialogStack}>
            <DialogTitle className={styles.dialogTitle}>{batch ? "批次新增班次" : initialShift ? "編輯班次" : "新增班次"}</DialogTitle>
            <DialogDescription className={styles.description}>
              {unit.name} · {employee?.name} · {batch ? `${editorDates.length} 個選取日期` : editorDates[0] && rosterDateLabel(editorDates[0])}
            </DialogDescription>
            {editorDates.length > 0 && <ShiftForm key={editorDates.join(",")} initial={initialShift} shifts={current.shifts} saving={saving} dirty={dirty}
              date={batch ? undefined : editorDates[0]}
              batch={batch === "add"} clearOnly={!batch && Boolean(awayOn(editorDates[0]))}
              canContinue={!batch && nextEditable(editorDates[0]) !== undefined}
              markDirty={() => { setDirty(true); setDismissMessage("") }} save={saveFromEditor} dismissMessage={dismissMessage} />}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function BatchGuide({ kind, start }: { kind: BatchMode; start(): void }) {
  const deleting = kind === "delete"
  const Icon = deleting ? Trash2 : CalendarPlus
  return (
    <Dialog presentation="auto" onOpenChange={(open, details) => {
      if (!open && details.returnValue === "start") start()
    }}>
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone={deleting ? "danger" : "primary"}>
        <Icon size={17} aria-hidden="true" /><span>{deleting ? "批次刪除" : "批次新增"}</span>
      </DialogTrigger>
      <DialogContent className={`${styles.dialog} ${styles.summaryDialog}`}>
        <DialogTitle className={styles.dialogTitle}>{deleting ? "批次刪除班次" : "批次新增班次"}</DialogTitle>
        <DialogDescription className={styles.description}>
          {deleting ? "選取有排班記錄的日期，核對筆數後清為未排。" : "一次為同一位人員排多個日期。已排日期會保留，勾選覆蓋才會替換。"}
        </DialogDescription>
        <div className={styles.actions}>
          <DialogClose className={deleting ? styles.cancel : buttons.basic} data-tone={deleting ? undefined : "neutral"}>
            {!deleting && <X size={17} aria-hidden="true" />}<span>取消</span>
          </DialogClose>
          <DialogClose className={deleting ? styles.secondary : buttons.basic} data-tone={deleting ? undefined : "primary"} value="start">
            {!deleting && <CalendarDays size={17} aria-hidden="true" />}<span>開始選日期</span>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ShiftForm({ initial, shifts, saving, dirty, batch, clearOnly, date, canContinue, markDirty, save, dismissMessage }: {
  initial?: RosterEntry
  shifts: RosterShiftType[]
  saving: boolean
  dirty: boolean
  batch: boolean
  /** The day is on approved 長假: its shift can only be cleared. */
  clearOnly: boolean
  date?: string
  canContinue: boolean
  markDirty(): void
  save(entry: RosterEntry | null, next: boolean, overwrite: boolean): Promise<string | undefined>
  dismissMessage: string
}) {
  const [code, setCode] = useState(initial?.code ?? null)
  const [segments, setSegments] = useState(() => (initial?.segments ?? []).map((segment, key) => ({ key, ...segment })))
  const [note, setNote] = useState(initial?.note ?? "")
  const [overwrite, setOverwrite] = useState(false)
  const [error, setError] = useState("")
  const [missingShift, setMissingShift] = useState(false)
  const [validationAttempt, setValidationAttempt] = useState(0)
  const shiftTrigger = useRef<HTMLButtonElement>(null)
  const fields = useRef<HTMLDivElement>(null)
  const errorId = useId()
  const timeErrorId = useId()
  const shiftNoteId = useId()
  const choices = rosterShiftChoices(shifts, initial)
  const selected = clearOnly ? undefined : choices.find((shift) => shift.code === code)
  // The list in use belongs to the unit when its selectable work shifts carry its department, else to the defaults.
  const listScope = shifts.find((shift) => shift.selectable && shift.kind === "work")?.departmentId ?? null
  const choiceTitle = (shift: RosterShiftType) => rosterShiftTitle(shift) + (shift.selectable || shift.legacy ? ""
    : shift.departmentId === listScope ? "（已停用）" : "（原班別）")
  const shiftDescription = [missingShift && errorId, selected?.note && shiftNoteId].filter(Boolean).join(" ") || undefined
  const timeIssue = selected?.kind === "work" ? rosterSegmentIssue(segments) : undefined
  const highlighted = validationAttempt ? timeIssue : undefined
  const firstInvalid = highlighted?.invalid.size ? Math.min(...highlighted.invalid) : undefined
  const timeConflict = error.startsWith("時段與 ")
  const timeError = highlighted?.message ?? (timeConflict ? error : undefined)
  const totals = selected?.kind === "work" && !timeIssue
    ? rosterHours(segmentRanges(segments)) : undefined

  useGSAP(() => {
    const body = fields.current
    const message = body?.querySelector<HTMLElement>("[data-time-error]")
    if (!body || !message) return
    body.scrollTop += message.getBoundingClientRect().top - body.getBoundingClientRect().top - 4
    message.focus({ preventScroll: true })
    const media = gsap.matchMedia(body)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-time-invalid]", { scale: 0.985, duration: 0.32, ease: "power2.out", clearProps: "transform" })
    })
    return () => media.revert()
  }, { scope: fields, dependencies: [validationAttempt], revertOnUpdate: true })

  function updateForm() {
    markDirty()
    setError("")
  }

  function applyDefaults(shift: RosterShiftType) {
    updateForm()
    setMissingShift(false)
    setValidationAttempt(0)
    const defaults = presetSegments(shift)
    setSegments((defaults.length || shift.kind === "off" ? defaults : [blankSegment])
      .map((segment, key) => ({ key, ...segment })))
  }

  function changeSegment(key: number, value: Partial<RosterSegment>) {
    updateForm()
    setSegments((items) => items.map((item) => item.key === key ? { ...item, ...value } : item))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!selected) {
      setMissingShift(true)
      setError("請先選擇工作班別或休假類型。")
      shiftTrigger.current?.focus({ preventScroll: true })
      return
    }
    if (timeIssue) {
      setError("")
      setValidationAttempt((attempt) => attempt + 1)
      return
    }
    const values = segments.map(({ start, end, startNextDay, endNextDay }) => ({ start, end, startNextDay, endNextDay }))
    const details = { code: selected.code, shiftId: selected.id, note: note.trim() || null }
    const entry: RosterEntry = selected.kind === "off"
      ? { ...details, kind: "off", segments: [] }
      : { ...details, kind: "work", segments: values }
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    setError("")
    const problem = await save(entry, submitter?.getAttribute("value") === "next", overwrite)
    if (problem) {
      setError(problem)
      setValidationAttempt((attempt) => attempt + 1)
    }
  }

  const timingButtonClass = batch ? `${styles.timingAction} ${buttons.basic}` : styles.timingAction
  const timingAlert = timeError && <p id={timeErrorId} className={styles.timeError}
    role="alert" tabIndex={-1} data-time-error><CircleAlert size={18} aria-hidden="true" />{timeError}</p>

  return (
    <form className={styles.form} method="post" action="/api/roster/draft" onSubmit={submit} noValidate aria-busy={saving}>
      <div className={styles.fields} ref={fields} inert={saving}>
        {initial && (
          <div className={styles.savedShift + " " + styles.currentShift}>
            <div>
              <strong>目前班次</strong>
              <p>{rosterEntrySummary(initial, shifts)}</p>
            </div>
            <Button type="button" className={styles.clearShift} disabled={saving} onClick={async () => {
              setError("")
              const problem = await save(null, false, false)
              if (problem) setError(problem)
            }}>清為未排</Button>
          </div>
        )}
        {clearOnly ? <p className={styles.shiftHelp}>這天已核准長假，只能清除班次，不能改排。</p> : <Select items={choices.map((shift) => ({ value: shift.code, label: choiceTitle(shift) }))}
          value={code} name="code" placeholder="選擇班別" presentation="popover" disabled={saving} onValueChange={(value) => {
          const choice = choices.find((shift) => shift.code === value)
          if (!choice) return
          setCode(choice.code)
          applyDefaults(choice)
        }}>
          <SelectLabel className={panel.label}>班別</SelectLabel>
          <SelectTrigger ref={shiftTrigger} className={styles.select} aria-required="true"
            aria-invalid={missingShift} aria-describedby={shiftDescription}>
            <SelectValue /><ChevronDown size={20} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent className={panel.options} sideOffset={4}>
            <ShiftOptions heading="工作班別" title={choiceTitle} shifts={choices.filter((shift) => !shift.legacy && shift.kind === "work")} />
            <ShiftOptions heading="休假與其他" title={choiceTitle} shifts={choices.filter((shift) => !shift.legacy && shift.kind === "off")} />
            <ShiftOptions heading="既有班別" title={choiceTitle} shifts={choices.filter((shift) => shift.legacy)} />
          </SelectContent>
        </Select>}
        {selected?.note && <p id={shiftNoteId} className={styles.shiftHelp}>{selected.note}</p>}
        {selected?.kind === "work" && (
          <>
            <div className={styles.shiftMetrics}>
              <div className={styles.savedShift}>
                <strong>工作時數</strong>
                <output aria-label="工作時數">{totals ? durationLabel(totals.work) : "—"}</output>
              </div>
              <div className={styles.savedShift}>
                <strong>加給時數</strong>
                <output aria-label="加給時數">{totals ? durationLabel(totals.allowance) : "—"}</output>
              </div>
            </div>
            <p className={styles.shiftHelp}>{rosterAllowanceNote}</p>
            {selected.departmentId === null && selected.code === "B" && <p className={styles.shiftHelp} aria-live="polite">
              兩頭班每段起訖各打卡一次{totals ? "，目前共 " + segments.length * 2 + " 次。" : "。"}
            </p>}
            <div className={styles.shiftTiming} data-time-invalid={timeConflict || undefined}>
              <div className={styles.shiftTimingHeader}>
                <h3 className={styles.sectionHeading}>排定時段</h3>
                {selected.defaults.length > 0 && <Button type="button" className={timingButtonClass}
                  data-tone={batch ? "neutral" : undefined} onClick={() => applyDefaults(selected)}>
                  {batch && <RotateCcw size={17} aria-hidden="true" />}<span>套用班別預設</span>
                </Button>}
              </div>
              <p className={styles.shiftHelp}>24 小時制，分鐘以 10 分鐘為單位。</p>
              {firstInvalid === undefined && timingAlert}
              {segments.map((segment, index) => {
                const invalid = highlighted?.invalid.has(index)
                const description = invalid ? timeErrorId : undefined
                return (
                  <Fragment key={segment.key}>
                    {index === firstInvalid && timingAlert}
                    <fieldset className={styles.segment} data-time-invalid={invalid || undefined}
                      aria-describedby={description}>
                      <legend>第 {index + 1} 段</legend>
                      <TimeFields kind="start" index={index} date={date} segment={segment}
                        issueId={description} change={(value) => changeSegment(segment.key, value)} />
                      <TimeFields kind="end" index={index} date={date} segment={segment}
                        issueId={description} change={(value) => changeSegment(segment.key, value)} />
                      {segments.length > 1 && <Button type="button" className={timingButtonClass} data-tone={batch ? "danger" : undefined} onClick={() => {
                        updateForm()
                        setSegments((items) => items.filter((item) => item.key !== segment.key))
                      }}>{batch && <Trash2 size={17} aria-hidden="true" />}<span>移除第 {index + 1} 段</span></Button>}
                    </fieldset>
                  </Fragment>
                )
              })}
              <Button type="button" className={styles.timingAction} onClick={() => {
                updateForm()
                setSegments((items) => [...items, { key: items[items.length - 1].key + 1, ...blankSegment }])
              }}><Plus size={18} aria-hidden="true" />新增時段</Button>
            </div>
          </>
        )}
        {selected && (
          <Field>
            <FieldLabel className={panel.label}>備註（選填）</FieldLabel>
            <Input className={styles.note} type="text" name="note" value={note} maxLength={rosterNoteLimit}
              onChange={(event) => { updateForm(); setNote(event.target.value) }} />
          </Field>
        )}
        {batch && <Field className={styles.nextDay}>
          <Checkbox name="overwrite" checked={overwrite}
            onCheckedChange={(checked) => {
              updateForm()
              setMissingShift(false)
              setOverwrite(checked === true)
            }}>
            <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
          </Checkbox>
          <FieldLabel>覆蓋已排的日期</FieldLabel>
        </Field>}
        {((error && !timeConflict) || dismissMessage) && <p id={errorId} className="notice error" role="alert"
          ref={(node) => {
            const body = node?.parentElement
            if (body) body.scrollTop = body.scrollHeight
          }}>{(!timeConflict && error) || dismissMessage}</p>}
      </div>
      <div className={styles.actionRow + " " + styles.formActions}>
        <DialogClose render={<Button focusableWhenDisabled />} className={batch ? buttons.basic : undefined} data-tone="neutral" disabled={saving}>
          <X size={17} aria-hidden="true" /><span>{dirty ? "放棄變更" : "取消"}</span>
        </DialogClose>
        {!clearOnly && <Button className={batch ? buttons.basic : undefined} data-tone="primary" type="submit" value="save" disabled={saving} focusableWhenDisabled>
          <Save size={17} aria-hidden="true" /><span>儲存班次</span>
        </Button>}
        {!clearOnly && canContinue && <Button data-tone="next" type="submit" value="next" disabled={saving} focusableWhenDisabled>
          <ArrowRight size={17} aria-hidden="true" /><span>儲存並編下一日</span>
        </Button>}
      </div>
    </form>
  )
}

function ShiftOptions({ heading, title, shifts }: {
  heading: string
  title(shift: RosterShiftType): string
  shifts: RosterShiftType[]
}) {
  if (!shifts.length) return null
  return (
    <SelectGroup>
      <SelectGroupLabel className={styles.shiftGroupLabel}>{heading}</SelectGroupLabel>
      {shifts.map((shift) => (
        <SelectItem key={shift.id} value={shift.code} className={panel.option}>
          <span className={styles.shiftChoice}>
            <strong>{title(shift)}</strong>
            {shift.defaults.length > 0 && <span>
              {shift.defaults.map(rangeLabel).join("、")}（{durationLabel(rosterHours(shift.defaults).work)}）
            </span>}
          </span>
          <SelectItemIndicator className={panel.indicator}><Check size={16} aria-hidden="true" /></SelectItemIndicator>
        </SelectItem>
      ))}
    </SelectGroup>
  )
}
