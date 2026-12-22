"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useId, useRef, useState, type Ref } from "react"
import { Button } from "@ui-sdk/react/button"
import { Calendar, CalendarDay, CalendarGrid, CalendarWeekday, CalendarWeekdays, CalendarWeeks } from "@ui-sdk/react/calendar"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/react/menu"
import { Calculator, CalendarHeart, CalendarPlus, ChevronDown, ChevronLeft, ChevronRight, Megaphone, PartyPopper, Pencil, Plus,
  Trash2 } from "lucide-react"
import { calendarDateLabel, calendarDayLabel, calendarFirstMonth, calendarLastMonth, calendarSeason, dateRangeLabel,
  dayHasMark, entriesOn, holidayTheme, monthAgenda, monthStats, type AgendaItem, type CalendarEntry, type CalendarHoliday,
  type CalendarKind, type CalendarOverview } from "../lib/hospital-calendar"
import type { CalendarUpdate } from "../lib/attention-items"
import { lunarCellText, lunarLabel, solarTerm } from "../lib/lunar"
import { monthLabel } from "../lib/attendance"
import { rosterTime } from "../lib/punch-roster"
import { offsetMonth } from "../lib/roster-calendar"
import { EmptyDayArt, HolidayIcon, SeasonArt } from "./calendar-art"
import { CalendarEditor, type EditorView } from "./calendar-editor"
import { CalendarUpdates } from "./calendar-updates"
import { PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./hospital-calendar.module.css"

gsap.registerPlugin(useGSAP)

const kindLabels = { holiday: "節日", event: "活動", announcement: "公告" } as const

// Remembers the month last shown, so a newly opened month slides in from the side the person moved towards.
let lastShown: { month: string; from?: string; at: number } | undefined

function slideDirection(month: string) {
  const now = performance.now()
  if (lastShown?.month !== month) lastShown = { month, from: lastShown?.month, at: now }
  const { from, at } = lastShown
  if (!from || now - at > 1500) return 0
  return month > from ? 1 : -1
}

const monthEnd = (month: string) => {
  const [year, index] = month.split("-").map(Number)
  return `${month}-${String(new Date(Date.UTC(year, index, 0)).getUTCDate()).padStart(2, "0")}`
}

const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

/** One month of the hospital calendar: days off and hours, the days with their holidays and entries, and the month's list. */
export function HospitalCalendar({ overview: initial, selectedDate, updates }: {
  overview: CalendarOverview
  selectedDate: string
  /** What others added or changed since the viewer last opened the calendar. */
  updates: CalendarUpdate[]
}) {
  const [overview, setOverview] = useState(initial)
  const [selected, setSelected] = useState(selectedDate)
  const [view, setView] = useState<EditorView>()
  const [open, setOpen] = useState(false)
  const invoker = useRef<HTMLElement | null>(null)
  const detailsHeading = useRef<HTMLHeadingElement>(null)
  const details = useRef<HTMLElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const pointer = useRef(false)

  const { month, today, canEdit, holidays, entries } = overview
  const year = Number(month.slice(0, 4))
  const stats = monthStats(month, holidays.map((holiday) => holiday.date))
  const byDate = new Map(holidays.map((holiday) => [holiday.date, holiday]))
  const previous = offsetMonth(month, -1)
  const next = offsetMonth(month, 1)
  const season = calendarSeason(month)

  useGSAP(() => {
    const direction = slideDirection(month)
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (direction) {
        gsap.from(grid.current, { xPercent: 9 * direction, opacity: 0, duration: 0.38, ease: "power2.out", clearProps: "transform,opacity" })
      }
      gsap.from("[data-stat]", { y: 8, opacity: 0, duration: 0.34, stagger: 0.07, ease: "power2.out", clearProps: "transform,opacity" })
      gsap.from("[data-season-art]", {
        scale: 0.88, rotation: -5, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
        clearProps: "transform,opacity",
      })
      gsap.from("[data-season-art] [data-art-float]", {
        y: 6, opacity: 0, duration: 0.5, stagger: 0.06, delay: 0.15, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root })

  function openView(next: EditorView, from?: HTMLElement | null) {
    // The dialog has no trigger part, so remember the button that opened it for focus on close. A menu item that
    // opens it is gone once the menu closes, so the menu passes its own button.
    invoker.current = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setView(next)
    setOpen(true)
  }

  /** Opens a day from outside the grid: its details come into view and take focus. */
  function show(date: string) {
    setSelected(date)
    requestAnimationFrame(() => detailsHeading.current?.focus())
  }

  function pick(date: string) {
    setSelected(date)
    // A tap on a stacked calendar brings the day into view; keyboard focus stays in the grid, so nothing moves then.
    if (!pointer.current) return
    pointer.current = false
    requestAnimationFrame(() => {
      const box = details.current?.getBoundingClientRect()
      if (box && box.top > window.innerHeight - 96) details.current?.scrollIntoView({ block: "nearest" })
    })
  }

  return (
    <div ref={root} className={styles.layout}>
      <CalendarUpdates fresh={updates} month={month} onPick={show} />
      <section className={`${panel.panel} ${styles.hero}`} data-season={season} aria-labelledby="calendar-month">
        <div className={styles.heroText}>
          <h2 id="calendar-month" className={styles.month}>{monthLabel(month)}</h2>
          <dl className={styles.stats}>
            <div data-stat><dt>放假</dt><dd><span className={styles.big}>{stats.off}</span> 天</dd></div>
            <div data-stat><dt>工時</dt><dd><span className={styles.big}>{stats.hours}</span> 小時</dd></div>
          </dl>
          <p className={styles.breakdown} data-stat>節日 {stats.holidays}・例假 {stats.sundays}・休假 {stats.saturdays}</p>
        </div>
        <SeasonArt className={styles.art} season={season} />
      </section>

      <nav className={styles.toolbar} aria-label="月份">
        <MonthLink month={previous} enabled={previous >= calendarFirstMonth} label="上個月" />
        <div className={styles.toolbarActions}>
          <Button className={`${buttons.basic} ${styles.hoursButton}`} data-tone="neutral"
            onClick={() => openView({ kind: "hours", year })}>
            <Calculator size={18} aria-hidden="true" /><span>全年工時</span>
          </Button>
          {canEdit && (
            <Button className={`${buttons.basic} ${styles.importButton}`} data-tone="primary"
              onClick={() => openView({ kind: "import" })}>
              <CalendarPlus size={18} aria-hidden="true" /><span>帶入國定假日</span>
            </Button>
          )}
        </div>
        <MonthLink month={next} enabled={next <= calendarLastMonth} label="下個月" />
      </nav>

      <div className={styles.board}>
        <section className={`${panel.panel} ${styles.calendarPanel}`} aria-label="全院月曆">
          <div ref={grid} className={styles.slide}>
            {/* Keys stay inside the month; the month buttons above turn it. */}
            <Calendar mode="single" month={month} today={today} value={selected} min={`${month}-01`} max={monthEnd(month)}
              locale="zh-TW" weekdayFormat="narrow" showOutsideDays={false}
              onValueChange={(value) => { if (typeof value === "string" && value.startsWith(`${month}-`)) pick(value) }}>
              <CalendarGrid className={`${draft.calendar} ${styles.calendar}`} aria-label={`${monthLabel(month)}全院行事曆`}
                onPointerDown={() => { pointer.current = true }}>
                <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
                <CalendarWeeks>{(cell) => {
                  const holiday = byDate.get(cell.date)
                  const dayEntries = entriesOn(entries, cell.date)
                  const events = dayEntries.filter((entry) => entry.kind === "event").length
                  const term = solarTerm(cell.date)
                  return (
                    <CalendarDay value={cell.date} className={`${draft.day} ${styles.day}`}
                      data-weekend={weekdayOf(cell.date) % 6 === 0} data-holiday={holiday ? "true" : undefined}
                      aria-label={calendarDayLabel(cell.date, {
                        holiday: holiday?.title, events, announcements: dayEntries.length - events,
                      })}>
                      <span className={`${draft.dayContent} ${styles.dayContent}`}>
                        <span className={draft.dateNumber}>{Number(cell.date.slice(8))}</span>
                        <span className={styles.lunar} data-term={term ? "true" : undefined}
                          data-has-holiday={holiday ? "true" : undefined}>{lunarCellText(cell.date)}</span>
                        {holiday && <span className={styles.holidayName}>{holiday.title}</span>}
                        <span className={styles.dot} data-shown={dayHasMark(entries, cell.date) ? "true" : undefined} />
                      </span>
                    </CalendarDay>
                  )
                }}</CalendarWeeks>
              </CalendarGrid>
            </Calendar>
          </div>
          <ul className={styles.legend} aria-label="圖例">
            <li><span className={styles.legendHoliday} aria-hidden="true" />節日（放假）</li>
            <li><span className={styles.legendWeekend} aria-hidden="true" />週六、週日</li>
            <li><span className={styles.legendToday} aria-hidden="true" />今天</li>
            <li><span className={styles.legendDot} aria-hidden="true" />有活動或公告開始</li>
          </ul>
        </section>

        <DayDetails key={selected} ref={details} headingRef={detailsHeading} date={selected} holiday={byDate.get(selected)}
          entries={entriesOn(entries, selected)} canEdit={canEdit}
          add={(kind, from) => openView({ kind, date: selected }, from)}
          edit={(holiday) => openView({ kind: "holiday", holiday, date: holiday.date })}
          remove={(holiday) => openView({ kind: "delete", holiday })}
          editEntry={(entry) => openView({ kind: entry.kind, entry, date: entry.startDate })}
          removeEntry={(entry) => openView({ kind: "deleteEntry", entry })} />
      </div>

      <Agenda items={monthAgenda(overview)} month={month} />

      <p className={styles.source}>
        農曆與節氣依香港天文台公開的公曆與農曆對照表換算。國定假日依「紀念日及節日實施條例」預填，實際放假以院方公告為準。
      </p>

      <CalendarEditor overview={overview} open={open} view={view} show={setView} close={() => setOpen(false)}
        finalFocus={() => invoker.current?.isConnected ? invoker.current : detailsHeading.current}
        onChange={(fresh, date) => {
          setOverview(fresh)
          if (date?.startsWith(`${fresh.month}-`)) setSelected(date)
        }} />
    </div>
  )
}

function MonthLink({ month, enabled, label }: { month: string; enabled: boolean; label: "上個月" | "下個月" }) {
  const previous = label === "上個月"
  const Icon = previous ? ChevronLeft : ChevronRight
  const content = <>
    {previous && <Icon size={20} aria-hidden="true" />}
    <span className={styles.navText}>{label}</span>
    {!previous && <Icon size={20} aria-hidden="true" />}
  </>
  return enabled
    ? <Button className={`${buttons.basic} ${styles.navButton}`} data-tone="neutral" aria-label={label}
      render={<PortalLink href={`/calendar?month=${month}`} />}>{content}</Button>
    : <Button className={`${buttons.basic} ${styles.navButton}`} data-tone="neutral" aria-label={label} disabled>{content}</Button>
}

const addChoices = [
  { kind: "holiday", label: "節日", Icon: CalendarHeart },
  { kind: "event", label: "活動", Icon: PartyPopper },
  { kind: "announcement", label: "公告", Icon: Megaphone },
] as const

/**
 * 新增: choose a holiday, an event or an announcement; on small touch screens the choices come up as a sheet. Each
 * choice opens a dialog, so the menu leaves focus to it instead of pulling it back to the button. A day has at most one
 * holiday, so a day that already has one offers only events and announcements.
 */
function AddMenu({ label, hasHoliday, onPick }: {
  label: string
  hasHoliday: boolean
  onPick(kind: CalendarKind, from: HTMLElement | null): void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <Menu presentation="auto" onAction={(value) => {
      const choice = addChoices.find((item) => item.kind === value)
      if (choice) onPick(choice.kind, trigger.current)
    }}>
      <MenuTrigger ref={trigger} render={<Button />} className={buttons.basic} data-tone="primary">
        <Plus size={18} aria-hidden="true" /><span>新增<span className="sr-only">：{label}</span></span>
        <ChevronDown size={16} aria-hidden="true" />
      </MenuTrigger>
      <MenuContent className={`${panel.options} ${styles.addMenu}`} sideOffset={6} collisionPadding={12}
        finalFocus="none">
        {addChoices.filter((choice) => !hasHoliday || choice.kind !== "holiday").map(({ kind, label: text, Icon }) => (
          <MenuItem key={kind} value={kind} className={`${panel.option} ${styles.addOption}`}>
            <Icon className={styles.itemIcon} data-kind={kind} size={20} aria-hidden="true" />{text}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  )
}

function LastChange({ item }: { item: CalendarHoliday | CalendarEntry }) {
  return item.updatedAt ? (
    <p className={styles.itemMeta}>
      最後修改：{item.updatedBy ? `${item.updatedBy}・` : ""}<time dateTime={item.updatedAt}>{rosterTime(item.updatedAt)}</time>
    </p>
  ) : null
}

function EntryIcon({ entry, size = 20 }: { entry: CalendarEntry; size?: number }) {
  const Icon = entry.kind === "event" ? PartyPopper : Megaphone
  return <Icon className={styles.itemIcon} data-kind={entry.kind} size={size} aria-hidden="true" />
}

function entryTime(entry: CalendarEntry) {
  if (entry.kind === "announcement") return `公告期間 ${dateRangeLabel(entry.startDate, entry.endDate)}`
  const range = entry.startDate === entry.endDate ? "" : `${dateRangeLabel(entry.startDate, entry.endDate)} `
  return entry.startTime && entry.endTime ? `${range}${entry.startTime}–${entry.endTime}` : `${range}全天`
}

/** The picked day: its holiday, events and announcements, with the maintenance actions for people who may edit. */
function DayDetails({ ref, headingRef, date, holiday, entries, canEdit, add, edit, remove, editEntry, removeEntry }: {
  ref: Ref<HTMLElement>
  headingRef: Ref<HTMLHeadingElement>
  date: string
  holiday?: CalendarHoliday
  entries: CalendarEntry[]
  canEdit: boolean
  add(kind: CalendarKind, from: HTMLElement | null): void
  edit(holiday: CalendarHoliday): void
  remove(holiday: CalendarHoliday): void
  editEntry(entry: CalendarEntry): void
  removeEntry(entry: CalendarEntry): void
}) {
  const id = useId()
  const lunar = [lunarLabel(date), solarTerm(date)].filter(Boolean).join("・")
  const empty = !holiday && !entries.length
  return (
    <section ref={ref} id="calendar-day" className={`${panel.panel} ${styles.details}`} aria-labelledby={`${id}-title`}>
      <header className={styles.detailsHead}>
        <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1} className={styles.sectionTitle}>{calendarDateLabel(date)}</h2>
        {lunar && <p className={styles.lunarLine}>{lunar}</p>}
      </header>
      {empty ? (
        <div className={styles.empty}>
          <EmptyDayArt className={styles.emptyArt} />
          <p>這天沒有活動</p>
        </div>
      ) : (
        <ul className={styles.items}>
          {holiday && (
            <li className={styles.item} data-kind="holiday">
              <HolidayIcon className={styles.itemIcon} theme={holidayTheme(holiday.title)} />
              <div className={styles.itemBody}>
                <p className={styles.itemTitle}><span className={styles.tag} data-kind="holiday">節日</span>{holiday.title}</p>
                <p className={styles.itemMeta}>放假一天，計入當月放假天數</p>
                {canEdit && <LastChange item={holiday} />}
                {canEdit && (
                  <div className={styles.itemActions}>
                    <Button className={buttons.basic} data-tone="primary" onClick={() => edit(holiday)}>
                      <Pencil size={18} aria-hidden="true" /><span>編輯<span className="sr-only">：{holiday.title}</span></span>
                    </Button>
                    <Button className={buttons.basic} data-tone="danger" onClick={() => remove(holiday)}>
                      <Trash2 size={18} aria-hidden="true" /><span>刪除<span className="sr-only">：{holiday.title}</span></span>
                    </Button>
                  </div>
                )}
              </div>
            </li>
          )}
          {entries.map((entry) => (
            <li key={entry.id} className={styles.item} data-kind={entry.kind}>
              <EntryIcon entry={entry} />
              <div className={styles.itemBody}>
                <p className={styles.itemTitle}><span className={styles.tag} data-kind={entry.kind}>{kindLabels[entry.kind]}</span>{entry.title}</p>
                <p className={styles.itemMeta}>{entryTime(entry)}{entry.location && `・${entry.location}`}</p>
                {entry.content && <p className={styles.itemContent}>{entry.content}</p>}
                {canEdit && <LastChange item={entry} />}
                {canEdit && (
                  <div className={styles.itemActions}>
                    <Button className={buttons.basic} data-tone="primary" onClick={() => editEntry(entry)}>
                      <Pencil size={18} aria-hidden="true" /><span>編輯<span className="sr-only">：{entry.title}</span></span>
                    </Button>
                    <Button className={buttons.basic} data-tone="danger" onClick={() => removeEntry(entry)}>
                      <Trash2 size={18} aria-hidden="true" /><span>刪除<span className="sr-only">：{entry.title}</span></span>
                    </Button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div className={styles.detailsActions}>
          <AddMenu label={calendarDateLabel(date)} hasHoliday={Boolean(holiday)} onPick={add} />
        </div>
      )}
    </section>
  )
}

function Agenda({ items, month }: { items: AgendaItem[]; month: string }) {
  return (
    <section className={`${panel.panel} ${styles.agenda}`} aria-labelledby="calendar-agenda">
      <h2 id="calendar-agenda" className={styles.sectionTitle}>本月事項</h2>
      {items.length ? (
        <ul className={styles.agendaList}>
          {items.map((item) => (
            <li key={item.key} className={styles.agendaItem} data-kind={item.kind}>
              <span className={styles.agendaDate}>{dateRangeLabel(item.start, item.end)}</span>
              {item.entry ? <EntryIcon entry={item.entry} /> : <HolidayIcon className={styles.itemIcon} theme={holidayTheme(item.label)} />}
              <span className={styles.agendaLabel}><span className="sr-only">{kindLabels[item.kind]}：</span>{item.label}</span>
            </li>
          ))}
        </ul>
      ) : <p className={styles.muted}>{monthLabel(month)}沒有節日、活動或公告。</p>}
    </section>
  )
}
