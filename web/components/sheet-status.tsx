"use client"

import type { ComponentType, ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { ArrowLeftRight, ChevronRight, CircleCheck, Clock, RotateCcw, TriangleAlert, Undo2, Users, WandSparkles, X } from "lucide-react"
import type { Reminder } from "../lib/roster-reminders"
import { forceText, type NoteGroup, type SheetStatus } from "../lib/unit-sheet"
import buttons from "./action-button.module.css"
import approval from "./roster-approval.module.css"
import styles from "./sheet-status.module.css"

type Icon = ComponentType<{ size?: number; "aria-hidden"?: "true" }>
const stateIcons: Record<SheetStatus, Icon> = { live: CircleCheck, returned: Undo2, waiting: Clock, taken: RotateCcw, unsent: Users }
const noteIcons = { alert: TriangleAlert, done: CircleCheck, filled: WandSparkles, reading: Clock, unit: ArrowLeftRight }

const Words = ({ title, children }: { title: ReactNode; children: ReactNode }) =>
  <span className={styles.words}><strong>{title}</strong><span>{children}</span></span>

/** Where the roster of a month sheet stands and what to mind, a card each of one form: an icon, a title and a line below. Only the
 * first, the state, is filled, and only what is in force or was sent back spreads its ring; more moving would hide it. */
export function SheetStatusBar({ unit, size, status, title, detail, force, editing, edits, children }: {
  unit: string
  size?: string
  /** Left out while the roster is read, and for a unit the viewer has no part in. */
  status?: SheetStatus
  title?: string
  detail?: string
  /** An earlier roster stays in force beside this one. */
  force?: boolean
  /** The sheet can be changed: a phone leaves the unit out, which the page behind it names. */
  editing?: boolean
  /** What was changed here, and whether that is saved. On a phone it goes into the state's card, so that the first change does not move the days under the finger. */
  edits?: { text: string; note: string }
  children?: ReactNode
}) {
  const StateIcon = status && stateIcons[status]
  return (
    <div className={styles.bar} data-editing={editing || undefined}>
      <p className={styles.unit}><strong>{unit}</strong>{size && <span>{size}</span>}</p>
      <div className={styles.cards}>
        {StateIcon && title && <div className={styles.card} data-status={status}>
          <span className={styles.icon}><StateIcon size={22} aria-hidden="true" /></span>
          {/* Why it was sent back stays to be read; there the change goes beside the title. */}
          <Words title={<>{title}{edits && status === "returned" && <span className={styles.edits}>・{edits.text}</span>}</>}>
            <span data-replaced={edits && status !== "returned" ? "" : undefined}>{detail}</span>
            {edits && status !== "returned" && <span className={styles.edits}>{edits.text}{edits.note}</span>}</Words></div>}
        {force && <StatusNote tone="green" icon="done" title={forceText} detail="新版核准後才會更換" />}
        {children}
      </div>
    </div>
  )
}

/** One thing to mind: red has to be dealt with or is a shortage, orange is to look at, green is well and blue only tells. With a list,
 * which is too long for the card, it opens a window that names them all; with onClick, detail says what the card does. */
export function StatusNote({ tone, icon, title, detail, list, wide, gathered, onClick }: {
  tone: "red" | "orange" | "green" | "blue"
  /** changed: the orange edge that changed days have. */
  icon: keyof typeof noteIcons | "changed"
  title: string
  detail: string
  list?: NoteGroup[]
  /** Left out on a phone, where the state's card tells it. */
  wide?: boolean
  /** Left out on a phone, where one card stands for them all. */
  gathered?: boolean
  onClick?: () => void
}) {
  const NoteIcon = icon === "changed" ? undefined : noteIcons[icon]
  const face = <><span className={styles.icon}>{NoteIcon ? <NoteIcon size={22} aria-hidden="true" /> : <i className={styles.edge} aria-hidden="true" />}</span>
    <Words title={title}>{list ? <>{detail && `${detail}・`}<Go /></>
      : onClick ? <span className={styles.go}>{detail}<ChevronRight size={18} aria-hidden="true" /></span> : detail}</Words></>
  if (onClick) return <Button className={styles.card} data-tone={tone} onClick={onClick}>{face}</Button>
  if (!list) return <div className={styles.card} data-tone={tone} data-wide={wide || undefined} data-gathered={gathered || undefined}>{face}</div>
  return <NoteWindow title={detail ? `${title}，${detail}` : title}
    trigger={<DialogTrigger render={<Button />} className={styles.card} data-tone={tone} data-gathered={gathered || undefined}>{face}</DialogTrigger>}><NoteItems list={list} /></NoteWindow>
}

/** What the month is reminded of, a card each. A phone has one card for them all, or the days would be off the screen. */
export function SheetReminders({ list }: { list: Reminder[] }) {
  const several = list.length > 1
  return <>
    {list.map((item) => <StatusNote key={item.title} tone={item.tone} icon="alert" title={item.title} detail={item.detail} list={item.list} gathered={several} />)}
    {several && <NoteWindow title={`${list.length} 項提醒`} trigger={<DialogTrigger render={<Button />} className={styles.card} data-tone={list[0].tone} data-narrow>
      <span className={styles.icon}><TriangleAlert size={22} aria-hidden="true" /></span>
      <Words title={`${list.length} 項提醒`}>{[...new Set(list.map((item) => item.about))].join("、")}・<Go /></Words></DialogTrigger>}>
      {list.map((item) => <section key={item.title} className={styles.part}>
        <h3 data-tone={item.tone}>{item.title}{item.list && `，${item.detail}`}</h3>
        {item.list ? <NoteItems list={item.list} /> : <p>{item.detail}</p>}
      </section>)}
    </NoteWindow>}
  </>
}

/** The same in a line each, where the roster is about to be sent. */
export function ReminderLines({ list }: { list: Reminder[] }) {
  return <ul>{list.map((item) => <li key={item.title}><strong>{item.title}</strong>
    {item.list ? <MoreLine title={item.title} text={item.detail}><NoteItems list={item.list} /></MoreLine>
      : <span>{item.detail}</span>}</li>)}</ul>
}

/** A line with a count, which opens a window with all of it. */
export function MoreLine({ title, text, wide, children }: { title: string; text: string; wide?: boolean; children: ReactNode }) {
  return <NoteWindow wide={wide} title={`${title}，${text}`} trigger={<DialogTrigger render={<Button />} type="button" className={styles.more}
    aria-label={`${title}，${text}，查看清單`}>{text}・<Go /></DialogTrigger>}>{children}</NoteWindow>
}

const Go = () => <span className={styles.go}>查看清單<ChevronRight size={18} aria-hidden="true" /></span>

const NoteItems = ({ list }: { list: NoteGroup[] }) => <dl className={styles.list}>{list.map(([name, items]) => <div key={name}>
  <dt>{name}</dt><dd>{items.map((item, index) => <span key={index}>{item}</span>)}</dd></div>)}</dl>

/** A window that names what a card only counts. */
function NoteWindow({ title, trigger, wide, children }: { title: string; trigger: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <Dialog presentation="auto">
      {trigger}
      {/* The sheet behind it takes no keys, such as Ctrl+Z, while the list is read. */}
      <DialogContent className={`${approval.dialog} ${styles.window}`} data-wide={wide || undefined} initialFocus="content" onKeyDown={(event) => event.stopPropagation()}>
        <DialogTitle className={styles.listTitle}>{title}</DialogTitle>
        {children}
        <div className={styles.windowClose}>
          <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral"><X size={17} aria-hidden="true" /><span>關閉</span></DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}
