"use client"

import { useMemo, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { ArrowRight, CalendarClock, CalendarDays, CalendarPlus, Eraser, Pencil, Plus, Trash2, X } from "lucide-react"
import type { RosterPerson, RosterUnit } from "../lib/roster-db"
import type { ApprovalState } from "../lib/roster-approval"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { rosterFeature } from "../lib/features"
import type { RosterHolidays } from "../lib/hospital-calendar"
import { rosterAttention } from "../lib/attention-items"
import type { PageAttention } from "../lib/attention-items-db"
import {
  dateWeekday, dayMinutes, dutyName, groupRosterDays, monthDates, offsetDate, rosterDateLabel, rosterEntrySummary, shortRosterDate,
  hasCarriedWork, weekDates, weekdayName, workWindow, type RosterView,
} from "../lib/roster-calendar"
import { leaveRoom, plannedDaysOff, type LeaveDayOff } from "../lib/roster-days-off"
import { dutyBadge, dutyNeighbours, dutyNotice } from "../lib/duty"
import { validRosterDate, validRosterMonth, type RosterDraft, type RosterEntry } from "../lib/roster-draft"
import { leaveDayLabel, longLeaveLabel, longLeaveOn, mergeLongLeaves, onLeaveDay, workedDays, type LeaveDay } from "../lib/long-leave"
import { inOrder, stampLabel } from "../lib/unit-sheet"
import { mergeUnitDays, ownDayLabel, ownFirst, rosterMemberStatusLabel, shiftBadge, workingCount, type RosterUnitView } from "../lib/roster-view"
import { ProgressUpdates } from "./approval-progress"
import { AttentionItem, AttentionList } from "./attention-items"
import { FeatureHeader } from "./feature-header"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { useRosterIdentity } from "./admin-identity-controls"
import { RosterApprovalFooter, rosterApprovalHeading } from "./roster-approval-actions"
import { RosterDateDetails, RosterMonthlyHours, RosterOwnLegend, RosterTimeTrack, RosterWeek } from "./roster-overview"
import { RosterUnitSelect } from "./roster-unit-select"
import { monthOrWeek, PeriodNav } from "./period-nav"
import { UnitSheet } from "./unit-sheet"
import { ShiftForm, type LeaveChoice } from "./roster-shift-form"
import { Notice } from "./notice"
import { ConfirmHead } from "./message"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./roster-draft.module.css"
import shiftDialog from "./shift-dialog.module.css"

type BatchMode = "add" | "delete"
const emptyDraft: RosterDraft = { revision: 0, days: [], shifts: [] }

export function RosterDraftEditor({ unit, units, month, today, people, viewerId, draft, approval, approvalError,
  initialView, initialDate, opensSheet, readsUnit, unitView, leaveDays, holidays, attention }: {
  unit: RosterUnit
  units: RosterUnit[]
  month: string
  today: string
  people: RosterPerson[]
  viewerId: number
  draft?: RosterDraft
  approval?: ApprovalState
  approvalError?: string
  initialView: RosterView
  initialDate: string
  /** Whether the page opens 全單位排班 at once, as links kept from before 主管簽核 opened it itself do. */
  opensSheet?: boolean
  /** Whether colleagues come from the read-only unit view, for people who edit only themselves. */
  readsUnit: boolean
  unitView?: RosterUnitView
  /** Whose whole shift is on approved leave, by the unit view; null when it could not be read. */
  leaveDays?: LeaveDay[] | null
  /** The holidays by 全院行事曆, only shown: any day can be planned. */
  holidays?: RosterHolidays
  /** 待處理事項: the viewer's own rosters not sent yet or returned, whichever unit and month are shown. */
  attention?: PageAttention<"roster">
}) {
  const router = useRouter()
  const rosterIdentity = useRosterIdentity()
  const [monthPending, startMonthNavigation] = useTransition()
  const [view, setView] = useState<RosterView>(initialView)
  const [activeDate, setActiveDate] = useState(initialDate)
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
  // Shifts added since the editor opened: closing it then leads on to sending the roster.
  const shiftsAdded = useRef(false)
  const [arrivals, setArrivals] = useState(0)
  const [dismissMessage, setDismissMessage] = useState("")
  const [status, setStatus] = useState<{ tone: "done" | "info" | "error"; text: string }>()
  // Everyone plans their own days here; the rest of the unit is planned in 全單位排班.
  const employee = people.find((person) => person.employeeId === viewerId)
  const memberApproval = employee && approval?.members?.[employee.employeeId]
  const saving = writeMessage !== undefined
  const grouped = useMemo(() => groupRosterDays(current.days), [current.days])
  const editableIds = useMemo(() => people.map((person) => person.employeeId), [people])
  // The calendar always shows the whole unit with the viewer first; colleagues the viewer cannot edit come from the
  // read-only unit view, and own days keep notes and the latest saves.
  const overviewPeople = useMemo(() => ownFirst(inOrder(unitView?.people ?? people, approval?.order), viewerId),
    [unitView, people, viewerId, approval?.order])
  const viewerShown = overviewPeople.some((person) => person.employeeId === viewerId)
  const overviewGrouped = useMemo(() => groupRosterDays(mergeUnitDays(current.days, unitView?.days, editableIds)),
    [current.days, unitView, editableIds])
  // The type of a 長假 comes only for people whose roster the viewer may see in full; the unit view names just the days.
  const longLeaves = useMemo(() => mergeLongLeaves(Object.values(approval?.members ?? {}).flatMap((member) => member.longLeaves ?? []),
    unitView?.longLeaves), [approval, unitView])
  const overviewWorked = useMemo(() => workedDays(overviewGrouped, longLeaves, leaveDays ?? undefined),
    [overviewGrouped, longLeaves, leaveDays])
  const personDays = employee ? grouped.get(employee.employeeId) : undefined
  /** The days planned in this unit's roster. Another unit's in force are only shown, until a shift is put in their place. */
  const ownDays = useMemo(() => personDays && new Map([...personDays].filter(([, day]) => !day.unit)), [personDays])
  const monthDays = monthDates(month)
  const holidayOn = (date: string) => holidays?.titles[date]
  const editable = Boolean(draft && memberApproval?.canEdit)
  const weekly = view === "week"
  const week = weekDates(activeDate)
  const initialShift = batch ? undefined : ownDays?.get(editorDates[0])
  const awayOn = (date: string) => longLeaveOn(longLeaves, employee?.employeeId, date)
  const awayDates = monthDays.filter(awayOn)
  const plannable = monthDays.filter((date) => !awayOn(date))
  const awayFilled = awayDates.filter((date) => ownDays?.has(date))
  const awayNames = [...new Set(awayDates.map((date) => longLeaveLabel(awayOn(date)!)))].join("、")
  const inMonth = [...personDays?.values() ?? []].filter((day) => day.date.startsWith(month + "-"))
  const filled = inMonth.filter((day) => !day.unit).length
  const formerUnits = [...new Set(inMonth.flatMap((day) => day.unit ?? []))].join("、")
  const progress = !draft ? "草稿儲存尚未啟用" : employee
    ? `${employee.name} ${inMonth.length}/${monthDays.length} 日已填${formerUnits ? `・灰底 ${inMonth.length - filled} 日是${formerUnits}已生效的班` : ""}${batch ? "" : !editable ? "・唯讀" : weekly ? "・可編輯" : "・點日期編輯"}` : undefined

  if (sourceDraft !== draft) {
    setSourceDraft(draft)
    setCurrent(draft ?? emptyDraft)
  }

  function startBatch(kind: BatchMode) {
    setResumeWeek(weekly)
    setView("month")
    setBatch(kind)
    setStatus(undefined)
  }

  function stopBatch() {
    if (resumeWeek) setView("week")
    setResumeWeek(false)
    setBatch(null)
    setBatchDates([])
  }

  /** Opens another month in the view its own roster calls for; moving on by the week asks to stay on the week. */
  function loadMonth(date: string, keepWeek = false) {
    const query = new URLSearchParams({ unit: String(unit.id), month: date.slice(0, 7), date })
    if (keepWeek) query.set("view", "week")
    startMonthNavigation(() => router.push(`/roster?${query}`, { scroll: false }))
  }

  /** Brings where the viewer's roster stands and is sent into view. */
  function showApproval() {
    if (batch) stopBatch()
    requestAnimationFrame(() => {
      const heading = document.getElementById(rosterApprovalHeading)
      heading?.focus()
      heading?.closest("section")?.scrollIntoView({ block: "nearest" })
    })
  }

  function navigate(date: string) {
    if (monthPending || !validRosterDate(date)) return
    if (date.startsWith(month + "-")) setActiveDate(date)
    else loadMonth(date, weekly)
  }

  function changeView(value: string | null) {
    if (monthPending || value === view || (value !== "month" && value !== "week")) return
    stopBatch()
    setStatus(undefined)
    setView(value)
  }

  function changeMonth(target: string) {
    if (monthPending || !validRosterMonth(target)) return
    const dates = monthDates(target)
    const date = dates[Math.min(Number(activeDate.slice(8)), dates.length) - 1]
    if (target === month) setActiveDate(date)
    else loadMonth(date)
  }

  function openEditor(dates: string[]) {
    setEditorDates(dates)
    setDirty(false)
    setDismissMessage("")
    setStatus(undefined)
  }

  function calendarChanged(value: string | string[] | null) {
    if (monthPending) return
    if (!batch) {
      // Pressing the selected date again would clear it; here it opens that day like any other date.
      const date = typeof value === "string" ? value : activeDate
      if (!date.startsWith(month + "-")) return
      if (employee) editDay(date)
      else setActiveDate(date)
      return
    }
    setBatchDates(Array.isArray(value) ? value.filter((date) =>
      date.startsWith(month + "-") && (batch === "delete" ? ownDays?.has(date) : !awayOn(date)),
    ) : [])
  }

  /** Selects a day, and opens it where the viewer's roster can still be changed. */
  function editDay(date: string) {
    if (monthPending || batch) return
    setActiveDate(date)
    setStatus(undefined)
    if (!editable) return
    if (awayOn(date) && !ownDays?.has(date)) {
      setStatus({ tone: "info", text: `${rosterDateLabel(date)}已核准長假。不能排班。` })
    } else openEditor([date])
  }

  /** What pressing one of the viewer's own cells in the week does. Drafts load a month at a time, so a neighbouring month opens first. */
  function weekCellAction({ employeeId: person }: { employeeId: number }, date: string) {
    if (!draft || !employee || person !== viewerId || !validRosterDate(date)) return undefined
    if (!date.startsWith(month + "-")) {
      return { label: `切換到 ${Number(date.slice(5, 7))} 月`, run: () => { if (!monthPending) loadMonth(date, true) } }
    }
    const filledIn = ownDays?.has(date)
    if (!editable || (awayOn(date) && !filledIn)) return undefined
    return { label: filledIn ? "編輯班次" : personDays?.has(date) ? "改排班次" : "新增班次", run: () => editDay(date) }
  }

  async function persist(entry: RosterEntry | null, dates: string[]) {
    if (writeInFlight.current) return "正在處理班次，請稍候。"
    if (!employee || !dates.length) return "請先選擇人員和日期。"
    if (!editable) return "這份班表目前無法編輯，請重新載入。"
    writeInFlight.current = true
    setWriteMessage(entry ? "正在儲存班次…" : "正在刪除班次…")
    setStatus(undefined)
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
      // Another unit's day in force shows again once nothing is planned in its place.
      if (!entry) router.refresh()
      setStatus({ tone: "done", text: entry ? `已儲存 ${dates.length} 日班次。` : `已將 ${dates.length} 日清為未排。` })
    } catch (error) {
      return error instanceof Error ? error.message : "暫時無法儲存班次，請稍後再試。"
    } finally {
      writeInFlight.current = false
      setWriteMessage(undefined)
    }
  }

  /** The scheduled person's 特休 or 補休 for the dates the editor would save. */
  function leaveChoice(code: LeaveDayOff, overwrite: boolean): LeaveChoice | undefined {
    const plan = code === "AL" ? memberApproval?.annualLeave : memberApproval?.compLeave
    if (!employee || !plan) return
    // 補休 without an opening balance is what overtime earned; only 特休 needs one first.
    if (code === "AL" && "set" in plan && !plan.set) return { set: false }
    if (!("availableMinutes" in plan)) return
    const dates = editorTargets(overwrite)
    return { set: true, dates: dates.length, ...leaveRoom({ code, availableMinutes: plan.availableMinutes, loaded: draft?.days ?? [],
      current: current.days, employeeId: employee.employeeId, month, today, dates, away: (date) => Boolean(awayOn(date)) }) }
  }

  /** The dates the editor would save: a batch leaves those planned already unless they are to be replaced. */
  const editorTargets = (overwrite: boolean) =>
    batch === "add" && !overwrite ? editorDates.filter((date) => !personDays?.has(date)) : editorDates

  /** The first thing to look at about 值班 once the editor's dates hold this day. */
  function dutyIssue(entry: RosterEntry, overwrite: boolean) {
    const dates = editorTargets(overwrite)
    const dayOf = (date: string) => dates.includes(date) ? entry : awayOn(date) ? undefined : personDays?.get(date)
    for (const date of new Set(dates.flatMap(dutyNeighbours))) {
      const duty = dayOf(date)?.duty
      const issue = duty && dutyNotice(dayOf, date, dutyName(duty, current.shifts))
      if (issue) return dates.length > 1 || date !== dates[0] ? `${shortRosterDate(date)} 的${issue}` : issue
    }
  }

  /** The next day of the month that can take a shift; 長假 days are passed over. */
  const nextEditable = (date: string) => monthDays.find((day) => day > date && !awayOn(day))

  async function saveFromEditor(entry: RosterEntry | null, next: boolean, overwrite: boolean) {
    const targets = editorTargets(overwrite)
    if (!targets.length) return "選取的日期都已排班。若要替換，請勾選「覆蓋已排的日期」。"
    const issue = await persist(entry, targets)
    if (issue) return issue
    if (entry && !initialShift) shiftsAdded.current = true
    const skipped = editorDates.length - targets.length
    if (skipped) setStatus({ tone: "done", text: `已儲存 ${targets.length} 日班次。保留 ${skipped} 日原班次。` })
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

  return (
    <>
      <LoadingFeedback message={writeMessage ?? (monthPending ? "正在載入班表…" : undefined)} />
      <FeatureHeader feature={rosterFeature} inert={saving}>
        {draft && <RosterMonthlyHours month={month} unitName={unit.name} people={people} days={grouped} />}
      </FeatureHeader>
      {attention && <div className={styles.attention} inert={saving}>
        <ProgressUpdates card="roster" fresh={attention.updates} readAt={attention.readAt} action={(update, title) => {
          if (update.of !== "roster_member") return
          const look = <><ArrowRight size={18} aria-hidden="true" /><span>查看</span></>
          const { month: of, unitId } = update.details
          if (of === month && unitId === unit.id) return (
            <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${title}`} onClick={showApproval}>{look}</Button>
          )
          const query = new URLSearchParams({ month: of })
          if (units.some((option) => option.id === unitId)) query.set("unit", String(unitId))
          return (
            <Button className={buttons.basic} data-tone="neutral" aria-label={`查看${title}`}
              render={<PortalLink href={`/roster?${query}`} prefetch={false} />}>{look}</Button>
          )
        }} />
        <AttentionList>
          {attention.waiting.map((item) => {
            const { title, status: label } = rosterAttention(item)
            const query = new URLSearchParams({ month: item.month })
            if (units.some((option) => option.id === item.unitId)) query.set("unit", String(item.unitId))
            const here = item.month === month && item.unitId === unit.id
            const go = <><ArrowRight size={18} aria-hidden="true" /><span>前往</span></>
            return (
              <AttentionItem key={item.month} icon={CalendarClock} title={title} reason={item.reason}
                badges={[{ label, tone: item.status === "returned" ? "issue" : "notice" }]}
                action={here
                  ? <Button className={buttons.basic} data-tone="primary" aria-label={`前往${title}`}
                    onClick={showApproval}>{go}</Button>
                  : <Button className={buttons.basic} data-tone="primary" aria-label={`前往${title}`}
                    render={<PortalLink href={`/roster?${query}`} />}>{go}</Button>} />
            )
          })}
        </AttentionList>
      </div>}
      <div className={styles.controls} inert={saving}>
        <div className={styles.unitControl}>
          <RosterUnitSelect units={units} selectedId={unit.id} month={month} date={activeDate} />
        </div>
        {(approval?.canArrange || editable) && <div className={styles.batchTools}>
          {approval?.canArrange && !batch && <UnitSheet unit={unit} month={month} today={today} opens={opensSheet} viewerId={viewerId} />}
          {editable && <>
          {batch ? <Button className={styles.secondary} onClick={stopBatch}>結束批次{batch === "add" ? "新增" : "刪除"}</Button> : <>
            <BatchGuide kind="add" start={() => startBatch("add")} />
            <BatchGuide kind="delete" start={() => startBatch("delete")} />
          </>}
          </>}
        </div>}
      </div>
      {approval?.unitPlan && <Notice tone="info" className={styles.saved} text="全單位排班已儲存、尚未送出"
        more={`${approval.unitPlan.people} 人 ${approval.unitPlan.days} 天，${approval.unitPlan.savedBy} ${stampLabel(approval.unitPlan.savedAt)} 儲存`} />}
      <div className={styles.surface} data-view={view} aria-busy={monthPending || saving} inert={saving}>
        <section className={panel.panel} aria-label="選擇排班日期">
          <div className={`${styles.toolbar} ${styles.periodToolbar}`}>
            <PeriodNav className={styles.period} label="班表期間" value={activeDate.slice(0, 7)} today={today} pending={monthPending}
              detail={weekly ? `${shortRosterDate(week[0])}–${shortRosterDate(week[6])}` : undefined}
              previous={weekly ? { label: "上一週", disabled: !validRosterDate(offsetDate(activeDate, -7)), go: () => navigate(offsetDate(activeDate, -7)) }
                : undefined}
              next={weekly ? { label: "下一週", disabled: !validRosterDate(offsetDate(activeDate, 7)), go: () => navigate(offsetDate(activeDate, 7)) }
                : undefined}
              select={changeMonth} view={view} views={monthOrWeek} viewLabel="行事曆期間" changeView={changeView} />
            <p className={styles.personProgress}>{progress}</p>
          </div>
          {awayDates.length > 0 && <p className={styles.awayNote} data-conflict={editable && awayFilled.length > 0 ? "" : undefined}>
            {awayDates.length === monthDays.length ? `整個月都是${awayNames}，不需排班。`
              : `${awayNames}共 ${awayDates.length} 天，不能排班。`}
            {editable && awayFilled.length > 0 && `${awayFilled.map(shortRosterDate).join("、")} 已排班，請清除後再送出。`}</p>}
          {readsUnit && !unitView && <Notice tone="error" text="暫時無法讀取單位班表" more="目前只顯示自己的班表" />}
          {!readsUnit && leaveDays === null && <Notice tone="error" text="暫時無法讀取休假資訊" more="上班人數可能包含休假的人" />}
          {holidays?.failed && <Notice tone="error" text="暫時無法讀取放假資訊" more="行事曆可能沒有標出節日，排班不受影響" />}
          {weekly ? <RosterWeek date={activeDate} today={today} people={overviewPeople} days={overviewGrouped} shifts={current.shifts}
            navigationPending={monthPending} selectDate={navigate} ownId={viewerId}
            longLeaves={longLeaves} leaveDays={leaveDays ?? undefined} cellAction={weekCellAction} holidayOn={holidayOn} /> : (
            <div className={styles.month}><Calendar key={batch ?? "single"} mode={batch ? "multiple" : "single"} month={month} today={today}
              value={batch ? batchDates : activeDate} locale="zh-TW" weekdayFormat="narrow" showOutsideDays={false} deselectable
              unavailable={batch === "delete" ? monthDays.filter((date) => !ownDays?.has(date)) : batch === "add" ? awayDates : undefined}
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
                  const onLeave = !away && onLeaveDay(leaveDays ?? undefined, entry)
                  const holiday = holidayOn(cell.date)
                  const badge = shiftBadge(entry, editable)
                  const picked = employee && `${employee.name} ${away
                    ? `${longLeaveLabel(away)}${entry ? `，已排 ${rosterEntrySummary(entry, current.shifts)}${entry.unit ? "" : "，請清除"}` : ""}`
                    : `${onLeave ? `${leaveDayLabel}，原排 ` : ""}${rosterEntrySummary(entry, current.shifts)}${entry && entry.effective !== true ? "（尚未生效）" : ""}`}，`
                  const self = viewerShown && viewerId !== employee?.employeeId
                    ? `${ownDayLabel(overviewGrouped.get(viewerId)?.get(cell.date), true, longLeaveOn(longLeaves, viewerId, cell.date),
                      onLeaveDay(leaveDays ?? undefined, overviewGrouped.get(viewerId)?.get(cell.date)))}，` : ""
                  return (
                    <CalendarDay value={cell.date} className={styles.day} data-weekend={dateWeekday(cell.date) % 6 === 0}
                      data-holiday={holiday ? "true" : undefined}
                      aria-label={`${rosterDateLabel(cell.date)}，${holiday ? `${holiday}放假，` : ""}${draft ? `${picked ?? ""}${self}${count}/${overviewPeople.length} 人上班` : "草稿尚未啟用"}`}>
                      <span className={styles.dayContent}>
                        <span className={styles.dateNumber}>{Number(cell.date.slice(8))}</span>
                        {holiday && <span className={styles.holidayName}>{holiday}</span>}
                        {away && <span className={styles.dayBadge} data-kind="off" data-shift="L">假</span>}
                        {onLeave && <span className={styles.dayBadge} data-kind="off" data-shift="L">休</span>}
                        {badge && (!away || entry) && <span className={styles.dayBadge} data-kind={entry?.kind ?? "empty"} data-shift={entry?.code}
                          data-elsewhere={entry?.unit && ""}>
                          {badge}</span>}
                        {entry?.duty && <span className={styles.dayBadge} data-kind="duty" data-elsewhere={entry.unit && ""}>{dutyBadge(dutyName(entry.duty, current.shifts))}</span>}
                        <span className={styles.dayCount} data-filled={count > 0}>
                          {draft ? <>{count}<span className={styles.dayCountTotal}>/{overviewPeople.length}</span></> : "—"}
                        </span>
                        <span className={styles.dayTracks} aria-hidden="true">
                          {lanes.slice(0, 4).map((lane, index) =>
                            <RosterTimeTrack key={index} slots={lane.slots} start={0} end={dayMinutes} showEffect showCarried own={lane.own} />,
                          )}
                        </span>
                      </span>
                    </CalendarDay>
                  )
                }}</CalendarWeeks>
              </CalendarGrid>
            </Calendar></div>
          )}
          {!weekly && draft && <RosterOwnLegend own={viewerShown} carried={hasCarriedWork(overviewWorked)} showEffect
            holiday={monthDays.some(holidayOn)} />}
          {batch && (
            <div className={styles.batchPanel}>
              <p>{batch === "add" ? "選日期套用同一班次。已排日期預設保留。" : "選取有排班記錄的日期，確認後清為未排。"}</p>
              <div className={styles.actionRow}>
                <Button className={batch === "add" ? buttons.basic : undefined} data-tone="neutral" onClick={() => setBatchDates(monthDays.filter((date) =>
                  batch === "add" ? dateWeekday(date) >= 1 && dateWeekday(date) <= 5 && !awayOn(date) : ownDays?.has(date),
                ))}><CalendarDays size={17} aria-hidden="true" /><span>{batch === "add" ? "選取週間" : "選取已排"}</span></Button>
                <Button className={batch === "add" ? buttons.basic : undefined} data-tone="neutral" disabled={!batchDates.length} onClick={() => setBatchDates([])}>
                  <Eraser size={17} aria-hidden="true" /><span>清除選取</span>
                </Button>
                {batch === "add" ? <Button className={buttons.basic} data-tone="primary" disabled={!batchDates.length} onClick={() => openEditor(batchDates)}>
                  <CalendarPlus size={17} aria-hidden="true" /><span>設定班次（{batchDates.length} 日）</span>
                </Button> : <AlertDialog onOpenChange={(open, details) => {
                  if (!open && details.returnValue === "confirm") {
                    void persist(null, batchDates).then((problem) => {
                      if (problem) setStatus({ tone: "error", text: problem })
                      else stopBatch()
                    })
                  }
                }}>
                  <AlertDialogTrigger render={<Button />} data-tone="danger" disabled={saving || !batchDates.length}>
                    <Trash2 size={17} aria-hidden="true" /><span>刪除所選（{batchDates.length} 日）</span>
                  </AlertDialogTrigger>
                  <AlertDialogContent className={`${styles.dialog} ${styles.summaryDialog}`}>
                    <ConfirmHead alert icon={Trash2} message={{ tone: "bad", title: "確認批次刪除",
                      facts: [["員工", employee?.name], ["日期", batchDates.map(shortRosterDate).join("、")], ["天數", `${batchDates.length} 日`]],
                      text: <p>這些日期的班次會<strong>清為未排</strong>。</p> }} />
                    <div className={styles.actions}>
                      <AlertDialogClose className={styles.cancel}>取消</AlertDialogClose>
                      <AlertDialogClose className={styles.danger} value="confirm">確認刪除</AlertDialogClose>
                    </div>
                  </AlertDialogContent>
                </AlertDialog>}
              </div>
            </div>
          )}
          <div className={styles.saveStatus} role="status" aria-atomic="true">{status && <Notice tone={status.tone} text={status.text} />}</div>
        </section>
        <RosterDateDetails date={activeDate} people={overviewPeople} days={overviewGrouped} shifts={current.shifts}
          holiday={holidayOn(activeDate)} weekly={weekly} draftAvailable={!!draft} showEffect showCarried={!weekly} viewerId={viewerId} ownId={viewerId} longLeaves={longLeaves}
          leaveDays={leaveDays ?? undefined}
          countText={draft ? `${workingCount(overviewPeople, overviewWorked, activeDate)}/${overviewPeople.length} 人上班` : undefined}
          personStatus={(person) => {
            const member = approval?.members?.[person.employeeId]
            return member ? rosterMemberStatusLabel(member.status) : undefined
          }}
          personAction={(person) => {
            const action = batch ? undefined : weekCellAction(person, activeDate)
            if (!action) return undefined
            const planned = grouped.get(person.employeeId)?.get(activeDate)
            const Icon = planned ? Pencil : Plus
            return <Button className={`${buttons.basic} ${styles.dayAction}`} data-tone="neutral" onClick={action.run}
              aria-label={`${person.name} ${rosterDateLabel(activeDate)}，${action.label}`}>
              <Icon size={17} aria-hidden="true" /><span>{!planned ? "新增" : planned.unit ? "改排" : "編輯"}</span></Button>
          }} />
      </div>
      {approval && employee && memberApproval && <RosterApprovalFooter key={employee.employeeId}
        approval={approval} member={memberApproval} unitId={unit.id} employeeId={employee.employeeId} employeeName={employee.name}
        month={month} revision={current.revision} hasEntries={filled > 0}
        planned={plannable.filter((date) => personDays?.has(date)).length} plannable={plannable.length} arrivals={arrivals}
        disabled={monthPending || saving || batch !== null} />}
      {approvalError && <Notice tone="error" role="alert" text={approvalError} />}
      <Dialog open={editorDates.length > 0} presentation="auto" dismissible={!dirty && !saving}
        onDismissAttempt={() => {
          if (!saving) setDismissMessage("有未儲存的變更。請儲存，或使用「放棄變更」。")
        }}
        onOpenChange={(open) => { if (!open && !saving) setEditorDates([]) }}
        onOpenChangeComplete={(open) => {
          if (open || !shiftsAdded.current) return
          shiftsAdded.current = false
          setArrivals((count) => count + 1)
        }}>
        <DialogContent className={`${styles.dialog} ${styles.shiftDialog}`}>
          <div className={`${styles.dialogStack} ${shiftDialog.stack}`}>
            <header className={shiftDialog.header}>
              {editorDates.length > 0 && <div className={shiftDialog.date} aria-hidden="true">
                <span>{Number(editorDates[0].slice(5, 7))} 月</span>
                <strong>{batch ? `${editorDates.length} 天` : Number(editorDates[0].slice(8))}</strong>
              </div>}
              <div>
                <DialogTitle className={styles.dialogTitle}>{batch ? "批次新增班次" : initialShift ? "編輯班次" : "新增班次"}</DialogTitle>
                <DialogDescription className={shiftDialog.description}>
                  {unit.name} · {employee?.name}{editorDates.length > 0 && <> · {batch ? "選取的日期" : `星期${weekdayName(editorDates[0])}`}
                    <span className="sr-only">，{batch ? `共 ${editorDates.length} 天` : shortRosterDate(editorDates[0])}</span></>}
                </DialogDescription>
              </div>
            </header>
            {editorDates.length > 0 && <ShiftForm key={editorDates.join(",")} initial={initialShift} shifts={current.shifts} saving={saving} dirty={dirty}
              date={batch ? undefined : editorDates[0]}
              batch={batch === "add"} clearOnly={!batch && Boolean(awayOn(editorDates[0]))}
              canContinue={!batch && nextEditable(editorDates[0]) !== undefined}
              daysOff={{ allowed: holidays?.daysOff, planned: employee ? plannedDaysOff(current.days, employee.employeeId, month) : 0 }}
              leave={leaveChoice} dutyIssue={dutyIssue}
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
