"use client"

import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRouter } from "next/navigation"
import { bindDrag, createAutoScroll, dragThreshold } from "@ui-sdk/core"
import { AlertDialog, AlertDialogClose, AlertDialogContent } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { CircleCheck, Download, Eraser, GripVertical, Info, RefreshCw, RotateCcw, Save, Send, Table2, TriangleAlert, Undo2, WandSparkles, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import type { AutoSetting } from "../lib/auto-roster"
import { daysOffGaps, daysOffGapText, filledCells, filledEntry } from "../lib/auto-roster-plan"
import { dutyNeighbours, dutyNotice, dutyOf, dutyShifts } from "../lib/duty"
import { taipeiStamp } from "../lib/leave-request"
import { warnBeforeLeaving } from "../lib/leave-warning"
import { longLeaveOn } from "../lib/long-leave"
import type { ApprovalFailure, ApprovalPost } from "../lib/roster-approval"
import { dutyName, monthDates, rosterDateLabel, shortRosterDate } from "../lib/roster-calendar"
import type { RosterUnit } from "../lib/roster-db"
import { validRosterMonth, type RosterDuty, type RosterEntry, type RosterShiftType } from "../lib/roster-draft"
import { sheetReminders, type Reminder, type SheetRules } from "../lib/roster-reminders"
import { shiftBadge } from "../lib/roster-view"
import {
  blankDates, differences, dutyCounts, dutyNotices, editTotals, forceText, hasDuty, inOrder, leaveShortage, moved, noteGroups, noteList, sendProblem, sheetRows, shiftEntry, staffing, toChanges, unitDays, unsavedCount, versionText,
  type SheetCalendar, type SheetEdits, type SheetPerson, type SheetProblem, type SheetRow, type UnitSheet as Sheet,
} from "../lib/unit-sheet"
import { mergeSheet, openSheet, sheetReducer, stepCell, type OnScreen, type SheetCell, type SheetClash } from "../lib/unit-sheet-state"
import { downloadSheet } from "../lib/unit-sheet-xlsx"
import { useRosterIdentity } from "./admin-identity-controls"
import { PeriodNav } from "./period-nav"
import { SheetAutoDialog, type AutoResult } from "./unit-sheet-auto-dialog"
import { SheetCellDialog } from "./unit-sheet-cell-dialog"
import { SheetClashDialog } from "./unit-sheet-clash-dialog"
import { CardFace, cellSummary, nameTag, SheetGrid } from "./unit-sheet-grid"
import { SheetSendDialog, type SendRequest } from "./unit-sheet-send-dialog"
import { SheetReminders, SheetStatusBar, StatusNote } from "./sheet-status"
import { useBackClose } from "./use-back-close"
import { Notice, NoticeText } from "./notice"
import { ConfirmHead } from "./message"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"
import status from "./sheet-status.module.css"
import styles from "./unit-sheet.module.css"

gsap.registerPlugin(useGSAP)

/** keep: what is on screen, to merge with a new reading; notice: what to say once it is there. */
type Reading = { keep?: OnScreen; notice?: string }
type Loaded = { sheet: Sheet; calendar: SheetCalendar | null; version: number; notice?: string; merged?: SheetEdits; clashes?: SheetClash[] }
type Board = { dirty: boolean; work: OnScreen; letGo(): boolean }
const mergedText = (taken: number) => `${taken ? `已帶入對方的 ${taken} 天修改` : "已重新載入"}，保留您的編輯。請核對後再儲存。`
/** Answers a request to close: true when the window stays open, to ask first or to let go of a picked card. */
type Guard = RefObject<(() => boolean) | null>
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** The button to 全單位排班 and its window: the unit's whole month, people down and dates across. Closing it leaves the page it was opened on. */
export function UnitSheet({ unit, month, today, viewerId, opens, look }: {
  unit: RosterUnit
  month: string
  today: string
  viewerId: number
  opens?: boolean
  /** The class of the button where it stands among others of a page; without it, it is the main one of 班表編輯. */
  look?: string
}) {
  const [open, setOpen] = useState(false)
  const guard = useRef<(() => boolean) | null>(null)
  useEffect(() => { if (opens) setOpen(true) }, [opens])
  useBackClose(open, { content: "[data-window-title]", stays: guard, close: () => setOpen(false) })
  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      if (!next && guard.current?.()) details.cancel()
      else setOpen(next)
    }}>
      <DialogTrigger render={<Button />} {...look ? { className: look } : { className: `${buttons.basic} ${styles.open}`, "data-tone": "primary", "data-fill": "" }}>
        <Table2 size={18} aria-hidden="true" /><span>全單位排班</span>
      </DialogTrigger>
      <DialogContent className={styles.window} initialFocus="[data-window-title]">
        {open && <SheetWindow unit={unit} openingMonth={month} today={today} viewerId={viewerId} guard={guard} close={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function SheetWindow({ unit, openingMonth, today, viewerId, guard, close }: {
  unit: RosterUnit
  openingMonth: string
  today: string
  viewerId: number
  guard: Guard
  close(): void
}) {
  const [month, setMonth] = useState(openingMonth)
  const [loaded, setLoaded] = useState<Loaded>()
  const [failure, setFailure] = useState("")
  const [rereading, setRereading] = useState(false)
  const [asking, setAsking] = useState<{ month?: string }>()
  const request = useRef<AbortController>(null)
  const board = useRef<Board | null>(null)

  /** Reads a month; the one on screen stays until its new reading is there. */
  async function load(target: string, reading?: Reading) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setFailure("")
    if (!reading) setLoaded(undefined)
    setRereading(Boolean(reading))
    try {
      const response = await fetch(`/api/roster/sheet?${new URLSearchParams({ unit: String(unit.id), month: target })}`,
        { signal: controller.signal })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result?.sheet) throw new Error(result?.error || "暫時無法讀取全單位班表，請稍後再試。")
      const merged = reading?.keep && mergeSheet(result.sheet, reading.keep)
      setLoaded((before) => ({ sheet: result.sheet, calendar: result.calendar, version: (before?.version ?? 0) + 1,
        notice: merged ? mergedText(merged.taken) : reading?.notice, merged: merged?.edits, clashes: merged?.clashes }))
      setRereading(false)
    } catch (problem) {
      if (controller.signal.aborted) return
      setRereading(false)
      setFailure(problem instanceof Error && !(problem instanceof TypeError) ? problem.message : "暫時無法讀取全單位班表，請稍後再試。")
    }
  }

  useEffect(() => {
    void load(openingMonth)
    return () => request.current?.abort()
    // Read once as the window opens; the month changes through selectMonth after that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    guard.current = () => {
      if (board.current?.letGo()) return true
      if (board.current?.dirty) setAsking({})
      return Boolean(board.current?.dirty)
    }
    return () => { guard.current = null }
  }, [guard])

  function openMonth(target: string) {
    board.current = null
    setMonth(target)
    void load(target)
  }

  function selectMonth(target: string) {
    if (!validRosterMonth(target) || target === month) return
    if (board.current?.dirty) setAsking({ month: target })
    else openMonth(target)
  }

  const navigation = (
    <PeriodNav className={styles.month} label="班表月份" value={month} today={today} select={selectMonth} />
  )
  const closeButton = (
    <Button className={`${buttons.basic} ${styles.close}`} data-tone="neutral" aria-label="關閉全單位排班"
      onClick={() => { if (!guard.current?.()) close() }}><X size={20} aria-hidden="true" /></Button>
  )
  return (
    <>
      {loaded && !failure ? <SheetBoard key={loaded.version} loaded={loaded} today={today} viewerId={viewerId} navigation={navigation}
        closeButton={closeButton} board={board} rereading={rereading} reload={(reading) => void load(month, reading)} /> : <>
        <header className={styles.top}>
          <DialogTitle className={styles.title} tabIndex={-1} data-window-title>全單位排班</DialogTitle>
          {navigation}{closeButton}
        </header>
        {failure ? <div className={styles.failure} role="alert">
          <Notice tone="error" text={failure} />
          <Button className={buttons.basic} data-tone="neutral" onClick={() => void load(month, loaded && { keep: board.current?.work })}>
            <RefreshCw size={17} aria-hidden="true" /><span>重新載入</span></Button>
        </div> : <>
          <div role="status"><SheetStatusBar unit={unit.name} editing>
            <StatusNote tone="blue" icon="reading" title="讀取全單位班表" detail="請稍候" /></SheetStatusBar></div>
          <div className={styles.loading} aria-hidden="true"><div /></div>
        </>}
      </>}
      <AlertDialog open={asking !== undefined} onOpenChange={(open, details) => {
        if (open) return
        const target = asking?.month
        setAsking(undefined)
        if (details.returnValue !== "discard") return
        if (target) openMonth(target)
        else close()
      }}>
        <AlertDialogContent className={`${draft.dialog} ${draft.summaryDialog}`}>
          <ConfirmHead alert icon={TriangleAlert} message={{ tone: "bad", title: "放棄未儲存的變更？",
            text: <p>上次儲存後的編輯<strong>不會保留</strong>。</p> }} />
          <div className={draft.actions}>
            <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="neutral">繼續編輯</AlertDialogClose>
            <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="danger" value="discard">放棄變更</AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** duty: a 值班 card, which adds to what a day has instead of taking its place. */
type Card = { id: string; entry: RosterEntry | null; name: string; duty?: RosterDuty }
const eraser: Card = { id: "eraser", entry: null, name: "清除" }
const cardOf = (shift: RosterShiftType): Card => shift.kind === "duty" ? { id: String(shift.id), entry: null, name: shift.name, duty: dutyOf(shift) }
  : { id: String(shift.id), entry: shiftEntry(shift), name: shift.name }

/** Moves a person up or down the list. */
const handle = (person: SheetPerson, place: number) => (
  <button type="button" className={styles.handle} data-handle={person.employeeId}
    aria-label={`調整${person.name}的順序，目前第 ${place} 位，上下方向鍵移動`}><GripVertical size={18} aria-hidden="true" /></button>
)

function SheetBoard({ loaded, today, viewerId, navigation, closeButton, board, rereading, reload }: {
  loaded: Loaded
  today: string
  viewerId: number
  navigation: ReactNode
  closeButton: ReactNode
  board: RefObject<Board | null>
  rereading: boolean
  reload(reading: Reading): void
}) {
  const router = useRouter()
  const identity = useRosterIdentity()
  const { sheet, calendar } = loaded
  const { month, shifts, longLeaves } = sheet
  const [work, dispatch] = useReducer(sheetReducer, null, () => openSheet(sheet, loaded.merged))
  /** The days changed both here and by what was merged in, until one side is chosen. */
  const [clashes, setClashes] = useState(loaded.clashes ?? [])
  const [order, setOrder] = useState(() => sheet.people.map((person) => person.employeeId))
  const people = useMemo(() => inOrder(sheet.people, order), [sheet, order])
  const [picked, setPicked] = useState<Card>()
  const [active, setActive] = useState<SheetCell | undefined>(() =>
    sheet.people[0] && { employeeId: sheet.people[0].employeeId, date: today.startsWith(month) ? today : `${month}-01` })
  const [editing, setEditing] = useState<SheetCell>()
  const [sending, setSending] = useState(false)
  const [arranging, setArranging] = useState(false)
  const [daysOff, setDaysOff] = useState<ReadonlyMap<number, number>>(new Map())
  /** The runs of 自動排班, each with the edits there were before it. */
  const [runs, setRuns] = useState<{ before: SheetEdits; count: number; setting: AutoSetting; holidays: ReadonlySet<string>; daysOff: AutoResult["daysOff"] }[]>([])
  /** The unit's setting once it was changed here. */
  const [setting, setSetting] = useState<AutoSetting>()
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [conflict, setConflict] = useState("")
  const [refused, setRefused] = useState<{ problems: SheetProblem[]; rows: ReadonlyMap<number, SheetRow> }>()
  const [toast, setToast] = useState(() => loaded.notice ? { text: loaded.notice, done: true, key: 0 } : undefined)
  const [spoken, setSpoken] = useState("")
  const root = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const sendButton = useRef<HTMLButtonElement>(null)
  const autoButton = useRef<HTMLButtonElement>(null)
  const stroke = useRef(0)
  /** Whether the press that ends now drew across cells, so that its click does nothing more. */
  const drawn = useRef(false)
  /** The sheet with every step so far, which one stroke needs before the page is drawn again. */
  const latest = useRef(work)
  const popped = useRef<SheetCell[]>([])
  const stopDrag = useRef<() => void>(undefined)
  const ordering = useRef(Promise.resolve())
  const { contextSafe } = useGSAP({ scope: root })

  const unsaved = unsavedCount(work.edits, work.saved)
  const totals = editTotals(work.edits)
  // A roster sent back differs from the one in force; what matters then is what sending it would change there.
  const reference = useMemo(() => {
    const force = sheetRows(sheet.previous)
    const elsewhere = sheetRows(sheet.elsewhere ?? [])
    return new Map(sheet.people.map(({ employeeId: id }) => {
      const row = force.get(id)
      return [id, row ? new Map([...elsewhere.get(id) ?? [], ...row]) : work.base.get(id) ?? new Map()]
    }))
  }, [sheet, work.base])
  const changed = useMemo(() => differences(people, reference, work.rows, month), [people, reference, work.rows, month])
  const counts = useMemo(() => staffing(work.rows, sheet), [work.rows, sheet])
  const duties = useMemo(() => hasDuty(shifts, work.rows.values()) ? dutyCounts(work.rows, sheet) : undefined, [shifts, work.rows, sheet])
  const problems = useMemo(() => {
    const kept = new Map<number, SheetProblem[]>()
    for (const problem of refused?.problems ?? []) {
      if (refused?.rows.get(problem.employeeId) !== work.rows.get(problem.employeeId)) continue
      kept.set(problem.employeeId, [...kept.get(problem.employeeId) ?? [], problem])
    }
    return kept
  }, [refused, work.rows])
  // Taken back with 復原 or 全部還原, a run has nothing left to tell.
  const ran = runs.filter((run) => work.past.slice(work.past.findLastIndex((step) => step.cleared) + 1).some((step) => step.edits === run.before)).at(-1)
  const rules = useMemo((): SheetRules | undefined => {
    const own = setting ?? ran?.setting
    // A month that is over has no reminders but those of a run.
    if (!sheet.rules && !ran || !own) return sheet.rules
    return { worked: {}, ...sheet.rules, spans: own.spans, maxRun: own.maxRun, minRest: own.minRest, daysOff: ran?.daysOff ?? sheet.rules?.daysOff ?? {} }
  }, [sheet, setting, ran])
  const holidays = useMemo(() => calendar ? new Set(calendar.holidays.map((holiday) => holiday.date)) : ran?.holidays, [calendar, ran])
  const found = useMemo(() => sheetReminders({ sheet, people, rows: work.rows, rules, holidays, filled: Boolean(ran) }), [sheet, people, work.rows, rules, holidays, ran])
  // A run that gave someone more days off than asked for tells of that as well.
  const extra = useMemo(() => new Map([...ran ? daysOffGaps(work.rows, ran.setting, ran.daysOff) : []].filter(([, gap]) => gap > 0)), [ran, work.rows])
  const offGaps = useMemo(() => new Map([...found.offGaps, ...extra]), [found, extra])
  const units = useMemo(() => unitDays(work.rows), [work.rows])
  const blanks = people.reduce((total, person) =>
    total + blankDates(work.rows.get(person.employeeId)!, person.employeeId, month, longLeaves).length, 0)
  const cards = shifts.filter((shift) => shift.selectable)
  const wide = Math.max(1, ...shifts.filter((shift) => shift.kind !== "duty").filter((shift) => shift.selectable || sheet.days.some((day) => day.code === shift.code))
    .map((shift) => shiftBadge({ code: shift.code }, false).length), ...(sheet.elsewhere ?? []).map((day) => shiftBadge(day, false).length))
  const blocked = sendProblem(sheet, work.edits, work.rows)
  const version = versionText(sheet)
  const changedDays = changed.reduce((total, item) => total + item.days.length, 0)
  // What the cards under the title say, which the Excel file repeats.
  const sizeText = `${people.length} 人・未排 ${blanks} 格`
  const extraNote = noteList(noteGroups(people.flatMap((person): [string, string][] => {
    const gap = extra.get(person.employeeId)
    return gap ? [[person.name, daysOffGapText(gap)]] : []
  })), "休假多出", { total: `${extra.size} 人` })
  const reminders: Reminder[] = [...found.list, ...extraNote ? [{ ...extraNote, tone: "orange", about: "休假" } as const] : []]
  const ranText = ran && `已自動排入 ${ran.count} 格`
  const staffed = ran && !found.short.size && { title: "人力足夠", detail: "各時段都達到需要人數" }
  const unitNote = units.days > 0 && { title: units.title, detail: `灰底 ${units.days} 天，改排後由這份取代` }
  const changedText = `橘框 ${changed.length} 人 ${changedDays} 天`
  // Beside a roster in force, days sent for approval have the edge too; only the rest is saved and not sent.
  const savedText = !unsaved && totals.days ? `，${totals.days < changedDays ? `其中 ${totals.days} 天` : ""}已儲存、尚未送出` : ""
  const changedNote = changed.length > 0 && { title: sheet.previous.length ? "和生效中班表不同" : "您改過的格子",
    detail: savedText ? changedText + savedText : `${changedText}，${version.status === "returned" || version.status === "taken" ? "重新" : ""}送出並核准後生效` }
  const nameOf = (id: number) => people.find((person) => person.employeeId === id)?.name ?? ""
  const cellNode = (cell: SheetCell | undefined) => cell ? root.current?.querySelector<HTMLElement>(
    `[data-person="${cell.employeeId}"] [data-cell="${cell.date}"]`) ?? null : null

  useEffect(() => {
    board.current = {
      dirty: unsaved > 0,
      work,
      letGo() {
        if (!picked) return false
        setPicked(undefined)
        return true
      },
    }
  }, [board, unsaved, work, picked])
  const dirty = unsaved > 0
  useEffect(() => dirty ? warnBeforeLeaving() : undefined, [dirty])
  useEffect(() => () => stopDrag.current?.(), [])
  useLayoutEffect(() => { latest.current = work }, [work])
  useEffect(() => {
    // What was brought in is told again once a side is chosen, not behind that question.
    if (!toast || clashes.length) return
    const timer = window.setTimeout(() => setToast(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [toast, clashes.length])

  // The shifts just placed settle into their cells.
  useGSAP(() => {
    const cells = popped.current
    popped.current = []
    if (!cells.length || calm()) return
    const placed = cells.map((cell) => cellNode(cell)?.firstElementChild).filter((node) => node instanceof HTMLElement)
    if (!placed.length) return
    // A whole month comes in day by day.
    const day = (_: number, node: HTMLElement) => Number(node.closest<HTMLElement>("[data-cell]")?.dataset.cell?.slice(8)) * 0.018
    gsap.fromTo(placed, { scale: 0.7 }, { scale: 1, duration: 0.28, ease: "back.out(2.2)", stagger: placed.length > 31 ? day : 0,
      overwrite: true, clearProps: "scale,transform" })
  }, { scope: root, dependencies: [work.rows] })

  const tell = (text: string, done = false) => setToast((before) => ({ text, done, key: (before?.key ?? 0) + 1 }))

  /** Why this day cannot take the card. */
  function refusal({ employeeId, date }: SheetCell, entry: RosterEntry | null) {
    const now = latest.current.rows.get(employeeId)?.get(date)
    if (!entry && now?.unit) return `${nameOf(employeeId)} ${shortRosterDate(date)} 是${now.unit}已生效的班，不能清除。要改排，請直接排上新的班別或休假。`
    if (entry && longLeaveOn(longLeaves ?? undefined, employeeId, date)) return `${nameOf(employeeId)} ${shortRosterDate(date)} 已核准長假。不能排班。`
    if (sheet.leaveDays.some((day) => day.employeeId === employeeId && day.date === date) && !work.edits.get(employeeId)?.has(date)) {
      return `${nameOf(employeeId)} ${shortRosterDate(date)} 已申請請假，銷假後才能改排。${
        now?.duty && !now.unit ? "要改派值班，請點選值班卡片再點這格。" : ""}`
    }
  }

  /** Why the person's 特休 or 補休 does not reach this day; one that already holds it stays as it is. */
  function shortage({ employeeId, date }: SheetCell, entry: RosterEntry | null) {
    const person = people.find((item) => item.employeeId === employeeId)
    const row = latest.current.rows.get(employeeId)
    if (entry?.kind !== "off" || !person || !row || row.get(date)?.code === entry.code) return undefined
    const short = leaveShortage(person, row, entry.code, month, longLeaves)
    return short && `${person.name} ${short.message}`
  }

  /** What a 休假 card says when nobody in the unit can take another day of it. */
  function usedUp(shift: RosterShiftType) {
    if (shift.kind !== "off") return undefined
    const short = people.map((person) => leaveShortage(person, work.rows.get(person.employeeId)!, shift.code, month, longLeaves))
    if (!short.length || short.some((item) => !item)) return undefined
    return short.every((item) => item!.unset) ? "未設定" : "餘額不足"
  }

  function put(cells: SheetCell[], entry: RosterEntry | null, exact = false) {
    const step = { type: "put" as const, entry, stroke: stroke.current, exact }
    const free: SheetCell[] = []
    let reason: string | undefined
    for (const cell of cells) {
      const refused = refusal(cell, entry) ?? shortage(cell, entry)
      if (refused) { reason ??= refused; continue }
      free.push(cell)
      latest.current = sheetReducer(latest.current, { ...step, cells: [cell] })
    }
    if (reason) tell(reason)
    if (!free.length) return
    popped.current = [...popped.current, ...free]
    dispatch({ ...step, cells: free })
    tellPlaced(free, reason !== undefined)
  }

  /** Says what a cell holds now, and what to look at again about 值班 around the cells just changed. */
  function tellPlaced(cells: SheetCell[], told: boolean) {
    const rowOf = (id: number) => latest.current.rows.get(id)!
    if (cells.length === 1) setSpoken(`${nameOf(cells[0].employeeId)} ${rosterDateLabel(cells[0].date)}，${
      cellSummary(rowOf(cells[0].employeeId).get(cells[0].date), shifts)}`)
    if (told || !duties) return
    for (const { employeeId, date } of cells) {
      const notices = dutyNotices(employeeId, rowOf(employeeId), sheet)
      const near = dutyNeighbours(date).find((day) => notices.get(day)?.kind === "time")
      if (near) return tell(`${nameOf(employeeId)} ${shortRosterDate(near)} 的${notices.get(near)!.text}，請確認。`)
    }
  }

  /** Adds 值班 to days that have a shift or a day off, or takes it off them. */
  function putDuty(cells: SheetCell[], duty: RosterDuty | null) {
    const step = { type: "duty" as const, duty, stroke: stroke.current }
    const held = (cell: SheetCell) => latest.current.rows.get(cell.employeeId)?.get(cell.date)
    const free: SheetCell[] = []
    let reason: string | undefined
    for (const cell of cells) {
      const day = `${nameOf(cell.employeeId)} ${shortRosterDate(cell.date)}`
      const refused = !duty ? undefined : longLeaveOn(longLeaves ?? undefined, cell.employeeId, cell.date) ? `${day} 已核准長假。不能排值班。`
        : !held(cell) ? `${day} 還沒排班別或休假，不能加排值班。`
        : held(cell)!.unit ? `${day} 是${held(cell)!.unit}已生效的班。請先改排班別或休假，再加排值班。` : undefined
      if (refused) { reason ??= refused; continue }
      free.push(cell)
      latest.current = sheetReducer(latest.current, { ...step, cells: [cell] })
    }
    if (reason) tell(reason)
    if (!free.length) return
    popped.current = [...popped.current, ...free]
    dispatch({ ...step, cells: free })
    tellPlaced(free, reason !== undefined)
  }

  /** What pressing this cell with the card does to it and to the cells drawn over after it: a 值班 it has already comes off. */
  function placing(card: Card, from: SheetCell) {
    if (!card.duty) return (cells: SheetCell[]) => put(cells, card.entry)
    const now = latest.current.rows.get(from.employeeId)?.get(from.date)
    const held = !now?.unit && now?.duty?.code === card.duty.code
    return (cells: SheetCell[]) => putDuty(cells, held ? null : card.duty!)
  }

  /** Puts a draft of 自動排班 on the sheet, as one step to undo. */
  function fill({ filled, cleared, known, setting, holidays, daysOff }: AutoResult) {
    const cells = new Map([...cleared.map((cell) => ({ ...cell, entry: work.base.get(cell.employeeId)?.get(cell.date) ?? null as RosterEntry | null })),
      ...filled.map(({ employeeId, date, code }) => ({ employeeId, date, entry: filledEntry(code, shifts) ?? null }))]
      .map((cell) => [`${cell.employeeId}/${cell.date}`, cell]))
    popped.current = [...cells.values()]
    setRuns([...runs, { before: work.edits, count: filled.length, setting, holidays: new Set(holidays), daysOff }])
    setSetting(setting)
    dispatch({ type: "fill", cells: [...cells.values()], filled: filledCells(filled), known })
    setArranging(false)
    setPicked(undefined)
    setSpoken(`已自動排入 ${filled.length} 格，尚未儲存`)
  }

  function use(cell: SheetCell) {
    setActive(cell)
    if (picked) {
      stroke.current += 1
      placing(picked, cell)([cell])
      return
    }
    const now = work.rows.get(cell.employeeId)?.get(cell.date)
    if (now?.unit) tell(`${nameOf(cell.employeeId)} ${shortRosterDate(cell.date)} 是${now.unit}已生效的班。要改排，請先點選班別或休假卡片。`)
    else if (now) {
      const reason = refusal(cell, null)
      if (reason) tell(reason)
      else setEditing(cell)
    } else tell("先點選班別或休假卡片，再點格子排入。")
  }

  function pick(card: Card) {
    const same = picked?.id === card.id
    setPicked(same ? undefined : card)
    setSpoken(same ? "已取消選取" : `已選取${card.name}，點格子${card.duty ? "加排，再點一次取消" : card.entry ? "排入" : "清除"}`)
  }

  function undo() {
    if (!work.past.length) return
    dispatch({ type: "undo" })
    setSpoken("已復原上一步")
  }

  function clear() {
    if (!totals.days) return
    dispatch({ type: "clear" })
    setPicked(undefined)
    tell(`已還原 ${totals.days} 格。按「復原」可以取回${work.saved.size ? "，按「儲存」後才會放棄已儲存的內容" : ""}。`, true)
  }

  const cellOf = (node: Element | null | undefined): SheetCell | undefined => {
    const cell = node?.closest<HTMLElement>("[data-cell]")
    const row = cell?.closest<HTMLElement>("[data-person]")
    return cell && row && root.current?.contains(cell) ? { employeeId: Number(row.dataset.person), date: cell.dataset.cell! } : undefined
  }

  /** Marks where a card would land: the cell, its person and its date. */
  function mark(cell?: SheetCell) {
    root.current?.querySelectorAll("[data-over]").forEach((node) => node.removeAttribute("data-over"))
    if (!cell) return
    const node = cellNode(cell)
    node?.setAttribute("data-over", "")
    node?.parentElement?.querySelector("th")?.setAttribute("data-over", "")
    root.current?.querySelector(`th[data-date="${cell.date}"]`)?.setAttribute("data-over", "")
  }

  function follow(node: HTMLElement | null, x: number, y: number) {
    if (node) node.style.transform = `translate(${x}px, ${y}px)`
  }

  /** A card follows a mouse or pen to a cell. Touch taps the card and then the cells, so the tray can scroll. */
  function dragCard(event: PointerEvent<HTMLButtonElement>, card: Card) {
    if (event.button !== 0 || event.pointerType === "touch") return
    let over: SheetCell | undefined
    let [x, y] = [event.clientX, event.clientY]
    const find = () => {
      over = cellOf(document.elementFromPoint(x, y))
      mark(over)
    }
    const scroll = createAutoScroll({ onScroll: find })
    const finish = () => {
      scroll.stop()
      mark()
      if (ghost.current) ghost.current.hidden = true
      root.current?.removeAttribute("data-dragging")
      stopDrag.current = undefined
    }
    const stop = bindDrag(event.currentTarget, event.nativeEvent, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onStart() {
        const face = root.current?.querySelector(`[data-card="${card.id}"] [data-face]`)
        ghost.current?.replaceChildren(...face ? [face.cloneNode(true)] : [])
        if (ghost.current) ghost.current.hidden = false
        root.current?.setAttribute("data-dragging", "card")
      },
      onMove(sample) {
        x = sample.x
        y = sample.y
        follow(ghost.current, x, y)
        find()
        scroll.update(x, y)
      },
      onEnd(_event, canceled) {
        finish()
        if (canceled || !over) return
        stroke.current += 1
        if (card.duty) putDuty([over], card.duty)
        else put([over], card.entry)
        setActive(over)
      },
    })
    stopDrag.current = () => { stop(); finish() }
  }

  /** With a card picked, a mouse or pen pressed on a cell fills the days it is drawn across, along that person's row. */
  function brush(event: PointerEvent<HTMLElement>) {
    drawn.current = false
    if (!picked || event.button !== 0 || event.pointerType === "touch") return
    const from = cellOf(event.target as Element)
    if (!from) return
    const dates = monthDates(month)
    const place = placing(picked, from)
    let reached = dates.indexOf(from.date)
    let x = event.clientX
    const row = (event.target as Element).closest("tr")!
    const paint = () => {
      const at = [...row.querySelectorAll<HTMLElement>("[data-cell]")].findIndex((node) => {
        const box = node.getBoundingClientRect()
        return x >= box.left && x < box.right
      })
      if (at < 0 || at === reached) return
      const cells = dates.slice(Math.min(at, reached), Math.max(at, reached) + 1).map((date) => ({ employeeId: from.employeeId, date }))
      reached = at
      place(cells)
      setActive({ employeeId: from.employeeId, date: dates[at] })
    }
    const scroll = createAutoScroll({ onScroll: paint })
    const stop = bindDrag(event.currentTarget, event.nativeEvent, {
      threshold: dragThreshold,
      onStart() {
        stroke.current += 1
        drawn.current = true
        place([from])
      },
      onMove(sample) {
        x = sample.x
        paint()
        scroll.update(x, sample.y)
      },
      onEnd() {
        scroll.stop()
        stopDrag.current = undefined
      },
    })
    stopDrag.current = () => { stop(); scroll.stop() }
  }

  /** Moves someone to another place; the order is kept at once and used wherever the unit is listed. */
  function reorder(id: number, to: number, focus = false) {
    const from = order.indexOf(id)
    const place = Math.max(0, Math.min(order.length - 1, to))
    if (from === place) return
    const next = moved(order, from, place)
    setOrder(next)
    setSpoken(`${nameOf(id)}移到第 ${place + 1} 位`)
    requestAnimationFrame(contextSafe(() => {
      const row = root.current?.querySelector<HTMLElement>(`tr[data-person="${id}"]`)
      if (focus) row?.querySelector<HTMLElement>("[data-handle]")?.focus()
      if (row && !calm()) gsap.fromTo(row.children, { backgroundColor: "#b8d4f4" }, { backgroundColor: "#ffffff", duration: 0.6, ease: "power1.out", overwrite: true, clearProps: "backgroundColor" })
    }))
    ordering.current = ordering.current.then(async () => {
      const result = await post({ action: "unitOrder", unitId: sheet.unit.id, month, employeeIds: next })
      // The page behind the window lists people in the same order.
      if (!result.error) return router.refresh()
      setOrder((shown) => shown === next ? order : shown)
      tell(result.error)
    })
  }

  function dragRow(event: PointerEvent<HTMLElement>) {
    const handle = (event.target as Element).closest<HTMLElement>("[data-handle]")
    if (!handle || event.button !== 0) return false
    const id = Number(handle.dataset.handle)
    const from = order.indexOf(id)
    let gap = from
    let y = event.clientY
    const find = () => {
      const rows = [...root.current!.querySelectorAll<HTMLElement>("tr[data-person]")].map((row) => row.getBoundingClientRect())
      gap = rows.filter((box) => y > box.top + box.height / 2).length
      const edge = gap < rows.length ? rows[gap].top : rows[rows.length - 1].bottom
      const view = scroller.current!.getBoundingClientRect()
      if (!line.current) return
      line.current.style.inlineSize = `${view.width}px`
      follow(line.current, view.left, edge - 2)
    }
    const scroll = createAutoScroll({ onScroll: find })
    const row = handle.closest("tr")
    const finish = () => {
      scroll.stop()
      row?.removeAttribute("data-moving")
      if (line.current) line.current.hidden = true
      if (ghost.current) ghost.current.hidden = true
      root.current?.removeAttribute("data-dragging")
      stopDrag.current = undefined
    }
    const stop = bindDrag(handle, event.nativeEvent, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onStart() {
        row?.setAttribute("data-moving", "")
        root.current?.setAttribute("data-dragging", "row")
        if (ghost.current) { ghost.current.textContent = nameOf(id); ghost.current.hidden = false }
        if (line.current) line.current.hidden = false
      },
      onMove(sample) {
        y = sample.y
        follow(ghost.current, sample.x, y)
        find()
        scroll.update(sample.x, y)
      },
      onEnd(_event, canceled) {
        finish()
        if (!canceled) reorder(id, gap > from ? gap - 1 : gap)
      },
    })
    stopDrag.current = () => { stop(); finish() }
    return true
  }

  function gridKey(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const handle = (event.target as Element).closest<HTMLElement>("[data-handle]")
    if (handle) {
      const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0
      if (!step) return
      event.preventDefault()
      const id = Number(handle.dataset.handle)
      reorder(id, order.indexOf(id) + step, true)
      return
    }
    const cell = cellOf(event.target as Element)
    if (!cell) return
    const next = stepCell(event.key, cell, order, monthDates(month))
    if (next) {
      event.preventDefault()
      setActive(next)
      cellNode(next)?.focus()
      return
    }
    const keys: Record<string, () => void> = {
      Enter: () => use(cell), " ": () => use(cell),
      Delete: () => { stroke.current += 1; put([cell], null) },
      Backspace: () => { stroke.current += 1; put([cell], null) },
    }
    if (!keys[event.key]) return
    event.preventDefault()
    keys[event.key]()
  }

  async function post(body: ApprovalPost): Promise<ApprovalFailure & { effective?: boolean; revision?: number } | { error?: undefined; effective?: boolean; revision?: number }> {
    try {
      const response = await fetch("/api/roster/approval", {
        method: "POST",
        headers: { "Content-Type": "application/json", [rosterIdentityHeader]: identity },
        body: JSON.stringify(body),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result) return { ...result, status: response.status, error: result?.error || "暫時無法處理全單位班表，請稍後再試。" }
      return result
    } catch {
      return { status: 503, error: "連線中斷，請稍後再試。" }
    }
  }

  async function save() {
    if (saving) return
    const edits = work.edits
    setSaving(true)
    const result = await post({ action: "unitSave", unitId: sheet.unit.id, month, revision: work.revision, changes: toChanges(edits),
      keys: Object.fromEntries(sheet.people.map((person) => [person.employeeId, person.key])) })
    setSaving(false)
    if (result.error !== undefined) {
      if ("status" in result && result.status === 409) setConflict(result.error)
      else tell(result.error)
      return
    }
    dispatch({ type: "saved", edits, revision: result.revision ?? 0 })
    tell(edits.size ? "已儲存。其他人還看不到這些變更。" : "已儲存。先前儲存的變更已放棄。", true)
    // The page behind the window tells what is saved and not sent.
    router.refresh()
  }

  async function exportSheet() {
    if (exporting) return
    setExporting(true)
    try {
      await downloadSheet({ sheet, rows: work.rows, reference, calendar, counts, duties, short: found.short, offGaps, at: taipeiStamp(new Date().toISOString()),
        people: people.map((person) => ({ person, badge: nameTag(person, units.units.get(person.employeeId))?.text })),
        notes: [version.title, version.force && forceText, version.detail, sizeText, ranText, staffed && staffed.title, ...reminders.map((item) => item.full), changedNote && `${changedNote.title}：${changedNote.detail}`, unitNote && `${unitNote.title}：${unitNote.detail}`,
          unsaved > 0 && "含尚未儲存的變更"].filter((note) => typeof note === "string") })
    } catch {
      tell("暫時無法匯出全單位班表，請稍後再試。")
    } finally {
      setExporting(false)
    }
  }

  async function send(request: SendRequest): Promise<ApprovalFailure | undefined> {
    const result = await post({ action: "unitSend", unitId: sheet.unit.id, month, baseKey: sheet.baseKey, revision: work.revision,
      changes: toChanges(work.edits), ...request })
    if (result.error !== undefined) {
      const failure = result as ApprovalFailure
      setRefused(failure.problems ? { problems: failure.problems, rows: work.rows } : undefined)
      return failure
    }
    setSending(false)
    router.refresh()
    reload({ notice: result.effective ? "已送出。班表已生效。" : "已送出簽核。" })
  }

  const edited = editing && work.rows.get(editing.employeeId)?.get(editing.date)
  const tray = (kind: RosterShiftType["kind"], title: string) => {
    const shown = kind === "duty" ? dutyShifts(shifts) : cards.filter((shift) => shift.kind === kind)
    if (kind === "duty" && !shown.length) return null
    return <div className={styles.group} role="group" aria-label={title}>
      <h2 aria-hidden="true">{title}</h2>
      {shown.map((shift) => {
        const spent = usedUp(shift)
        // A card in hand can still be put down.
        const off = spent !== undefined && picked?.id !== String(shift.id)
        return <button type="button" key={shift.id} className={styles.card} data-card={shift.id} aria-pressed={picked?.id === String(shift.id)}
          aria-disabled={off || undefined} onPointerDown={(event) => { if (!off) dragCard(event, cardOf(shift)) }} onClick={() => {
            if (!off) pick(cardOf(shift))
            else tell(spent === "未設定" ? `全單位都尚未設定${shift.name}餘額。請洽人事。` : `沒有人的${shift.name}餘額足夠再排一天。`)
          }}>
          <CardFace shift={shift} named={kind === "duty" && shown.length > 1} />
          {spent && <span className={styles.spent}>{spent}</span>}
        </button>
      })}
      {kind === "off" && <button type="button" className={styles.card} data-card={eraser.id} aria-pressed={picked?.id === eraser.id}
        onPointerDown={(event) => dragCard(event, eraser)} onClick={() => pick(eraser)}>
        <span data-face="" className={styles.eraser}><Eraser size={19} aria-hidden="true" /></span><span>清除</span>
      </button>}
    </div>
  }

  return (
    <div className={styles.board} ref={root} data-picked={picked ? "" : undefined} inert={rereading} aria-busy={rereading} onKeyDown={(event) => {
      if (event.key.toLowerCase() === "z" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !editing && !sending && !arranging) {
        event.preventDefault()
        undo()
      }
    }}>
      <header className={styles.top}>
        <DialogTitle className={styles.title} tabIndex={-1} data-window-title>全單位排班</DialogTitle>
        {navigation}
        <div className={styles.actions}>
          <Button className={buttons.basic} data-tone="neutral" disabled={!work.past.length} focusableWhenDisabled onClick={undo}>
            <Undo2 size={18} aria-hidden="true" /><span>復原</span></Button>
          <Button className={buttons.basic} data-tone="neutral" disabled={!totals.days} focusableWhenDisabled onClick={clear}>
            <RotateCcw size={18} aria-hidden="true" /><span>全部還原</span></Button>
          <Button ref={autoButton} className={buttons.basic} data-tone="neutral" onClick={() => setArranging(true)}>
            <WandSparkles size={18} aria-hidden="true" /><span>自動排班</span></Button>
          <Button className={`${buttons.basic} ${styles.export}`} data-tone="primary" disabled={exporting} focusableWhenDisabled onClick={() => void exportSheet()}>
            <Download size={18} aria-hidden="true" /><span>匯出 Excel</span></Button>
          <Button className={`${buttons.basic} ${styles.save}`} data-tone="primary" disabled={!unsaved || saving} focusableWhenDisabled onClick={() => void save()}>
            <Save size={18} aria-hidden="true" /><span>{saving ? "儲存中…" : unsaved ? `儲存（${unsaved}）` : "儲存"}</span></Button>
          <Button ref={sendButton} className={`${buttons.basic} ${styles.send}`} data-tone="primary" data-fill=""
            onClick={() => { if (blocked) tell(blocked); else setSending(true) }}>
            <Send size={18} aria-hidden="true" /><span>送出簽核</span></Button>
        </div>
        {closeButton}
      </header>
      <SheetStatusBar unit={sheet.unit.name} size={sizeText} status={version.status} title={version.title} detail={version.detail} force={version.force} editing
        edits={!ran && changedNote && !sheet.previous.length ? { text: changedText, note: savedText || "是您改過的" } : undefined}>
        {conflict && <div className={status.alert} role="alert"><StatusNote tone="red" icon="alert" title={conflict.split("，")[0]}
          detail="載入對方的修改，保留我的編輯" onClick={() => reload({ keep: work })} /></div>}
        <SheetReminders list={reminders} />
        {ran && ranText && <StatusNote tone="blue" icon="filled" title={ranText}
          detail={!unsaved ? "已儲存、尚未送出" : work.past.at(-1)?.edits === ran.before ? "尚未儲存，可按「復原」取消" : "尚未儲存"} />}
        {staffed && <StatusNote tone="green" icon="done" {...staffed} />}
        {unitNote && <StatusNote tone="blue" icon="unit" {...unitNote} />}
        {!ran && changedNote && <StatusNote tone="orange" icon="changed" {...changedNote} wide={!sheet.previous.length} />}
      </SheetStatusBar>
      <div className={styles.tray}>
        {tray("work", "班別")}{tray("duty", "值班")}{tray("off", "休假")}
        <p className={styles.hint}>{picked?.duty ? "點已有班別或休假的格子加排，再點一次取消，按 Esc 取消選取" : picked ? "點格子或沿同一列拖過多天，按 Esc 取消選取" : "拖曳或點選卡片排班，點班別可微調時段"}</p>
      </div>
      <div className={styles.scroller} ref={scroller} role="region" aria-label={`${sheet.unit.name}全單位班表，可捲動`}
        onPointerDown={(event) => { if (!dragRow(event)) brush(event) }}
        onClick={(event: MouseEvent) => { const cell = cellOf(event.target as Element); if (cell && !drawn.current) use(cell) }}
        onFocus={(event) => { const cell = cellOf(event.target); if (cell) setActive((now) => now?.employeeId === cell.employeeId && now.date === cell.date ? now : cell) }}
        onKeyDown={gridKey}>
        <SheetGrid people={people} rows={work.rows} reference={reference} month={month} shifts={shifts} longLeaves={longLeaves}
          problems={problems} calendar={calendar} counts={counts} duties={duties} before={sheet.before} leaveDays={sheet.leaveDays} wholeLeaveDays={sheet.wholeLeaveDays} short={found.short} offGaps={offGaps} rules={rules} active={active} viewerId={viewerId} wide={wide} lead={handle} />
      </div>
      <div className={styles.line} ref={line} hidden />
      <div className={styles.ghost} ref={ghost} hidden aria-hidden="true" />
      <p className="sr-only" role="status">{spoken}</p>
      {toast && !clashes.length && <p key={toast.key} className={styles.toast} role="status">
        {toast.done ? <CircleCheck size={20} aria-hidden="true" /> : <Info size={20} aria-hidden="true" />}<NoticeText text={toast.text} /></p>}
      {editing && edited && <SheetCellDialog name={nameOf(editing.employeeId)} date={editing.date} entry={edited} shifts={shifts}
        dutyIssue={(entry) => entry.duty && dutyNotice((date) => date === editing.date ? entry : work.rows.get(editing.employeeId)?.get(date)
          ?? sheet.before.find((day) => day.employeeId === editing.employeeId && day.date === date), editing.date, dutyName(entry.duty, shifts))}
        finalFocus={() => cellNode(editing)} close={() => setEditing(undefined)} apply={(entry) => {
          stroke.current += 1
          put([editing], entry, true)
          setEditing(undefined)
        }} />}
      {arranging && <SheetAutoDialog work={work} people={people} identity={identity} daysOff={daysOff}
        changeDaysOff={(id, days) => setDaysOff((before) => new Map(before).set(id, days))}
        finalFocus={() => autoButton.current} apply={fill} changeSetting={setSetting} close={() => setArranging(false)} reload={() => reload({ keep: work })} />}
      {sending && <SheetSendDialog sheet={sheet} rows={work.rows} rules={rules} holidays={holidays} changed={changed} senderName={people.find((person) => person.employeeId === viewerId)?.name}
        finalFocus={() => sendButton.current} send={send} close={() => setSending(false)} reload={() => reload({ keep: work })} />}
      {clashes.length > 0 && <SheetClashDialog sheet={sheet} clashes={clashes} finalFocus={() => cellNode(clashes[0])} choose={(side) => {
        setClashes([])
        if (side === "mine") return
        stroke.current += 1
        dispatch({ type: "set", stroke: stroke.current, cells: clashes.map(({ employeeId, date, theirs }) => ({ employeeId, date, entry: theirs })) })
      }} />}
    </div>
  )
}
