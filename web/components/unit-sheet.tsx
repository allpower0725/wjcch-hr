"use client"

import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRouter } from "next/navigation"
import { bindDrag, createAutoScroll, dragThreshold } from "@ui-sdk/core"
import { AlertDialog, AlertDialogClose, AlertDialogContent } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { CircleCheck, Download, Eraser, Info, RefreshCw, Save, Send, Table2, TriangleAlert, Undo2, WandSparkles, X } from "lucide-react"
import { rosterIdentityHeader } from "../lib/admin-identity"
import { shortageText, type AutoSetting } from "../lib/auto-roster"
import { daysOffShort, filledCells, filledEntry, sheetShortages } from "../lib/auto-roster-plan"
import { dutyBadge, dutyNeighbours, dutyNotice, dutyOf, dutyShifts, dutyTimes } from "../lib/duty"
import { taipeiStamp } from "../lib/leave-request"
import { longLeaveOn } from "../lib/long-leave"
import type { ApprovalFailure, ApprovalPost } from "../lib/roster-approval"
import { dutyName, monthDates, rosterDateLabel, shortRosterDate } from "../lib/roster-calendar"
import type { RosterUnit } from "../lib/roster-db"
import { validRosterMonth, type RosterDuty, type RosterEntry, type RosterShiftType } from "../lib/roster-draft"
import { shiftBadge } from "../lib/roster-view"
import {
  blankDates, differences, dutyCounts, dutyNotices, editTotals, hasDuty, inOrder, leaveShortage, moved, sendProblem, sheetRows, shiftEntry, staffing, staffingSpans, toChanges, unsavedCount, versionText,
  type SheetCalendar, type SheetEdits, type SheetProblem, type SheetRow, type UnitSheet as Sheet,
} from "../lib/unit-sheet"
import { openSheet, sheetReducer, type SheetCell } from "../lib/unit-sheet-state"
import { downloadSheet } from "../lib/unit-sheet-xlsx"
import { useRosterIdentity } from "./admin-identity-controls"
import { PeriodNav } from "./period-nav"
import { ShiftChip, shiftTimes, typeTone } from "./shift-chip"
import { SheetAutoDialog, type AutoResult } from "./unit-sheet-auto-dialog"
import { SheetCellDialog } from "./unit-sheet-cell-dialog"
import { badgeOf, cellSummary, SheetGrid } from "./unit-sheet-grid"
import { SheetSendDialog, type SendRequest } from "./unit-sheet-send-dialog"
import { Notice, NoticeText } from "./notice"
import { ConfirmHead } from "./message"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"
import styles from "./unit-sheet.module.css"

gsap.registerPlugin(useGSAP)

/** keep: changes to hold on to over a new reading; notice: what to say once it is there. */
type Reading = { keep?: SheetEdits; notice?: string }
type Loaded = Reading & { sheet: Sheet; calendar: SheetCalendar | null; version: number }
/** Answers a request to close: true when the window stays open, to ask first or to let go of a picked card. */
type Guard = RefObject<(() => boolean) | null>
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** The button to 全單位排班 and its window: the unit's whole month, people down and dates across. */
export function UnitSheet({ unit, month, today, viewerId, opens }: {
  unit: RosterUnit
  month: string
  today: string
  viewerId: number
  opens?: boolean
}) {
  const [open, setOpen] = useState(false)
  const guard = useRef<(() => boolean) | null>(null)
  useEffect(() => { if (opens) setOpen(true) }, [opens])
  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      if (!next && guard.current?.()) details.cancel()
      else setOpen(next)
    }}>
      <DialogTrigger render={<Button />} className={`${buttons.basic} ${styles.open}`} data-tone="primary" data-fill="">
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
  const board = useRef<{ dirty: boolean; edits: SheetEdits; letGo(): boolean } | null>(null)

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
      setLoaded((before) => ({ sheet: result.sheet, calendar: result.calendar, ...reading, version: (before?.version ?? 0) + 1 }))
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
          <Button className={buttons.basic} data-tone="neutral" onClick={() => void load(month, loaded && { keep: board.current?.edits })}>
            <RefreshCw size={17} aria-hidden="true" /><span>重新載入</span></Button>
        </div> : <>
          <div className={styles.state} role="status"><Info size={18} aria-hidden="true" />
            <span className={styles.who}>{unit.name}</span><span>讀取全單位班表…</span></div>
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

function SheetBoard({ loaded, today, viewerId, navigation, closeButton, board, rereading, reload }: {
  loaded: Loaded
  today: string
  viewerId: number
  navigation: ReactNode
  closeButton: ReactNode
  board: RefObject<{ dirty: boolean; edits: SheetEdits; letGo(): boolean } | null>
  rereading: boolean
  reload(reading: Reading): void
}) {
  const router = useRouter()
  const identity = useRosterIdentity()
  const { sheet, calendar } = loaded
  const { month, shifts, longLeaves } = sheet
  const [work, dispatch] = useReducer(sheetReducer, null, () => openSheet(sheet, loaded.keep))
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
    return new Map(sheet.people.map(({ employeeId: id }) => [id, force.get(id) ?? work.base.get(id)!]))
  }, [sheet, work.base])
  const changed = useMemo(() => differences(people, reference, work.rows, month), [people, reference, work.rows, month])
  const counts = useMemo(() => staffing(work.rows, month, sheet.before, longLeaves), [work.rows, month, sheet, longLeaves])
  const duties = useMemo(() => hasDuty(shifts, work.rows.values()) ? dutyCounts(work.rows, sheet) : undefined, [shifts, work.rows, sheet])
  const dutyIssues = useMemo(() => !duties ? [] : people.flatMap((person) =>
    [...dutyNotices(person.employeeId, work.rows.get(person.employeeId)!, sheet)].sort(([first], [second]) => first.localeCompare(second))
      .map(([date, notice]) => ({ ...notice, day: `${person.name} ${shortRosterDate(date)}` }))), [duties, people, work.rows, sheet])
  const toReassign = dutyIssues.filter((issue) => issue.kind === "leave").map((issue) => issue.day)
  const toCheck = dutyIssues.filter((issue) => issue.kind === "time").map((issue) => issue.day)
  const problems = useMemo(() => {
    const kept = new Map<number, SheetProblem[]>()
    for (const problem of refused?.problems ?? []) {
      if (refused?.rows.get(problem.employeeId) !== work.rows.get(problem.employeeId)) continue
      kept.set(problem.employeeId, [...kept.get(problem.employeeId) ?? [], problem])
    }
    return kept
  }, [refused, work.rows])
  // Taken back with 復原, a run has nothing left to tell.
  const ran = runs.filter((run) => work.past.some((step) => step.edits === run.before)).at(-1)
  const short = useMemo(() => ran && sheetShortages(sheet, work.rows, ran.setting, ran.holidays), [ran, sheet, work.rows])
  const shortDays = useMemo(() => {
    const days = new Map<string, string>()
    for (const item of short ?? []) staffingSpans.forEach((span, index) => {
      if (item.start >= span.end || item.end <= span.start) return
      const key = `${index}/${item.date}`
      days.set(key, [days.get(key), shortageText(item)].filter(Boolean).join("、"))
    })
    return days
  }, [short])
  const offShort = useMemo(() => ran ? daysOffShort(work.rows, ran.setting, ran.daysOff) : new Map<number, number>(), [ran, work.rows])
  const restless = people.filter((person) => offShort.has(person.employeeId))
  const blanks = people.reduce((total, person) =>
    total + blankDates(work.rows.get(person.employeeId)!, person.employeeId, month, longLeaves).length, 0)
  const cards = shifts.filter((shift) => shift.selectable)
  const wide = Math.max(1, ...shifts.filter((shift) => shift.kind !== "duty").filter((shift) => shift.selectable || sheet.days.some((day) => day.code === shift.code))
    .map((shift) => shiftBadge({ code: shift.code }, false).length))
  const blocked = sendProblem(sheet, work.edits, work.rows)
  const version = versionText(sheet)
  const changedDays = changed.reduce((total, item) => total + item.days.length, 0)
  // What the line under the title says, which the Excel file repeats.
  const sizeText = `${people.length} 人・未排 ${blanks} 格`
  const listed = (items: string[]) => `${items.slice(0, 3).join("、")}${items.length > 3 ? "…" : ""}`
  const ranTexts = ran && short && { count: `已自動排入 ${ran.count} 格`,
    staff: short.length ? `人力不足 ${short.length} 處：${listed(short.map(shortageText))}` : "各時段人力都足夠",
    rest: restless.length > 0 && `休假不足 ${restless.length} 人：${listed(restless.map((person) => `${person.name} 少 ${offShort.get(person.employeeId)} 天`))}` }
  const changedText = changed.length > 0 && `${sheet.previous.length ? "橘框和生效中班表不同" : "橘框是您改過的格子"}，共 ${changed.length} 人 ${changedDays} 天`
  const nameOf = (id: number) => people.find((person) => person.employeeId === id)?.name ?? ""
  const cellNode = (cell: SheetCell | undefined) => cell ? root.current?.querySelector<HTMLElement>(
    `[data-person="${cell.employeeId}"] [data-cell="${cell.date}"]`) ?? null : null

  useEffect(() => {
    board.current = {
      dirty: unsaved > 0,
      edits: work.edits,
      letGo() {
        if (!picked) return false
        setPicked(undefined)
        return true
      },
    }
  }, [board, unsaved, work.edits, picked])
  useEffect(() => () => stopDrag.current?.(), [])
  useLayoutEffect(() => { latest.current = work }, [work])
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [toast])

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
    if (entry && longLeaveOn(longLeaves ?? undefined, employeeId, date)) return `${nameOf(employeeId)} ${shortRosterDate(date)} 已核准長假。不能排班。`
    if (sheet.leaveDays.some((day) => day.employeeId === employeeId && day.date === date) && !work.edits.get(employeeId)?.has(date)) {
      return `${nameOf(employeeId)} ${shortRosterDate(date)} 已申請請假，銷假後才能改排。${
        work.rows.get(employeeId)?.get(date)?.duty ? "要改派值班，請點選值班卡片再點這格。" : ""}`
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
    const free: SheetCell[] = []
    let reason: string | undefined
    for (const cell of cells) {
      const day = `${nameOf(cell.employeeId)} ${shortRosterDate(cell.date)}`
      const refused = !duty ? undefined : longLeaveOn(longLeaves ?? undefined, cell.employeeId, cell.date) ? `${day} 已核准長假。不能排值班。`
        : !latest.current.rows.get(cell.employeeId)?.has(cell.date) ? `${day} 還沒排班別或休假，不能加排值班。` : undefined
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
    const held = latest.current.rows.get(from.employeeId)?.get(from.date)?.duty?.code === card.duty.code
    return (cells: SheetCell[]) => putDuty(cells, held ? null : card.duty!)
  }

  /** Puts a draft of 自動排班 on the sheet, as one step to undo. */
  function fill({ filled, cleared, known, setting, holidays, daysOff }: AutoResult) {
    const cells = new Map([...cleared.map((cell) => ({ ...cell, entry: work.base.get(cell.employeeId)?.get(cell.date) ?? null as RosterEntry | null })),
      ...filled.map(({ employeeId, date, code }) => ({ employeeId, date, entry: filledEntry(code, shifts) ?? null }))]
      .map((cell) => [`${cell.employeeId}/${cell.date}`, cell]))
    popped.current = [...cells.values()]
    setRuns([...runs, { before: work.edits, count: filled.length, setting, holidays: new Set(holidays), daysOff }])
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
    } else if (work.rows.get(cell.employeeId)?.has(cell.date)) {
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
      if (!result.error) return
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
    const dates = monthDates(month)
    const [row, column] = [order.indexOf(cell.employeeId), dates.indexOf(cell.date)]
    const go = (toRow: number, toColumn: number) => {
      const next = { employeeId: order[Math.max(0, Math.min(order.length - 1, toRow))], date: dates[Math.max(0, Math.min(dates.length - 1, toColumn))] }
      setActive(next)
      cellNode(next)?.focus()
    }
    const keys: Record<string, () => void> = {
      ArrowLeft: () => go(row, column - 1), ArrowRight: () => go(row, column + 1),
      ArrowUp: () => go(row - 1, column), ArrowDown: () => go(row + 1, column),
      Home: () => go(row, 0), End: () => go(row, dates.length - 1),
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
    tell("已儲存。其他人還看不到這些變更。", true)
  }

  async function exportSheet() {
    if (exporting) return
    setExporting(true)
    try {
      await downloadSheet({ sheet, rows: work.rows, reference, calendar, counts, duties, short: shortDays, offShort, at: taipeiStamp(new Date().toISOString()),
        people: people.map((person) => ({ person, badge: badgeOf(person)?.text })),
        notes: [version.title, ...version.details, sizeText, ...ranTexts ? [ranTexts.count, ranTexts.staff, ranTexts.rest] : [], changedText,
          toReassign.length > 0 && `已請假，值班請改派：${toReassign.join("、")}`,
          unsaved > 0 && "含尚未儲存的變更"].filter((note) => note !== false) })
    } catch {
      tell("暫時無法匯出全單位班表，請稍後再試。")
    } finally {
      setExporting(false)
    }
  }

  async function send(request: SendRequest): Promise<ApprovalFailure | undefined> {
    const result = await post({ action: "unitSend", unitId: sheet.unit.id, month, baseKey: sheet.baseKey, changes: toChanges(work.edits), ...request })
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
          <span data-face=""><ShiftChip tone={typeTone(shift)}>{kind === "duty" ? dutyBadge(shift.name) : shiftBadge(shift, false)}</ShiftChip></span>
          {kind === "duty" ? <><span className={shown.length > 1 ? undefined : "sr-only"}>{shift.name}</span><span className={styles.cardTimes}>{dutyTimes(shift.defaults[0])}</span></>
            : kind === "work" ? <><span className="sr-only">{shift.name}</span><span className={styles.cardTimes}>{shiftTimes(shift.defaults)}</span></> : <span>{shift.name}</span>}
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
          <Button ref={autoButton} className={buttons.basic} data-tone="neutral" onClick={() => setArranging(true)}>
            <WandSparkles size={18} aria-hidden="true" /><span>自動排班</span></Button>
          <Button className={`${buttons.basic} ${styles.export}`} data-tone="primary" disabled={exporting} focusableWhenDisabled onClick={() => void exportSheet()}>
            <Download size={18} aria-hidden="true" /><span>匯出 Excel</span></Button>
          <Button className={buttons.basic} data-tone="primary" disabled={!unsaved || saving} focusableWhenDisabled onClick={() => void save()}>
            <Save size={18} aria-hidden="true" /><span>{saving ? "儲存中…" : unsaved ? `儲存（${unsaved}）` : "儲存"}</span></Button>
          <Button ref={sendButton} className={`${buttons.basic} ${styles.send}`} data-tone="primary" data-fill=""
            onClick={() => { if (blocked) tell(blocked); else setSending(true) }}>
            <Send size={18} aria-hidden="true" /><span>送出簽核</span></Button>
        </div>
        {closeButton}
      </header>
      <div className={styles.state} data-alert={ran !== undefined || version.alert || changed.length > 0 || dutyIssues.length > 0 || conflict !== "" || undefined}>
        <Info size={18} aria-hidden="true" />
        <span className={styles.who}>{sheet.unit.name}・{sizeText}</span>
        {version.live && <strong className={styles.live}><CircleCheck size={20} aria-hidden="true" />{version.title}</strong>}
        {ran && ranTexts ? <>
          <strong>{ranTexts.count}</strong>
          <span>{ranTexts.staff}</span>
          {ranTexts.rest && <span>{ranTexts.rest}</span>}
          {unsaved > 0 && work.past.at(-1)?.edits === ran.before && <span>尚未儲存，可按「復原」取消</span>}
        </> : !version.live && <strong>{version.title}</strong>}
        {!ran && version.details.map((detail) => <span key={detail} data-minor={!version.alert && changed.length > 0 || undefined}>{detail}</span>)}
        {!ran && changedText && <span>{changedText}<span className={styles.more}>，送出後才會送簽</span></span>}
        {toReassign.length > 0 && <strong>已請假，值班請改派：{listed(toReassign)}</strong>}
        {toCheck.length > 0 && <span>值班和前後的班太近或重疊，請確認：{listed(toCheck)}</span>}
        {conflict && <span className={styles.conflict} role="alert">{conflict}
          <Button className={buttons.basic} data-tone="neutral" onClick={() => reload({ keep: work.edits })}><RefreshCw size={17} aria-hidden="true" /><span>重新載入，保留我的編輯</span></Button></span>}
      </div>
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
          problems={problems} calendar={calendar} counts={counts} duties={duties} before={sheet.before} leaveDays={sheet.leaveDays} short={shortDays} offShort={offShort} active={active} viewerId={viewerId} wide={wide} />
      </div>
      <div className={styles.line} ref={line} hidden />
      <div className={styles.ghost} ref={ghost} hidden aria-hidden="true" />
      <p className="sr-only" role="status">{spoken}</p>
      {toast && <p key={toast.key} className={styles.toast} role="status">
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
        finalFocus={() => autoButton.current} apply={fill} close={() => setArranging(false)} reload={() => reload({ keep: work.edits })} />}
      {sending && <SheetSendDialog sheet={sheet} rows={work.rows} changed={changed} senderName={people.find((person) => person.employeeId === viewerId)?.name}
        finalFocus={() => sendButton.current} send={send} close={() => setSending(false)} reload={() => reload({ keep: work.edits })} />}
    </div>
  )
}
