"use client"

import { Children, type ComponentType, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { ChevronRight, CircleCheck, Clock, RotateCcw, TriangleAlert, Undo2, Users, WandSparkles, X } from "lucide-react"
import { forceText, type NoteGroup, type SheetStatus, type StatusDetail } from "../lib/unit-sheet"
import buttons from "./action-button.module.css"
import approval from "./roster-approval.module.css"
import styles from "./sheet-status.module.css"

type Icon = ComponentType<{ size?: number; "aria-hidden"?: "true" }>
const tagIcons: Record<SheetStatus, Icon> = { live: CircleCheck, returned: Undo2, waiting: Clock, taken: RotateCcw, unsent: Users }
const noteIcons = { alert: TriangleAlert, done: CircleCheck, filled: WandSparkles }

/** Where the roster of a month sheet stands, as a coloured label, and under it what to mind. Only what is in force or was sent
 * back spreads its ring; more moving would hide it. */
export function SheetStatusBar({ who, status, title, force, details = [], tone, editing, edits, children }: {
  who: string
  /** Left out while the roster is read, and for a unit the viewer has no part in. */
  status?: SheetStatus
  title?: string
  /** An earlier roster stays in force beside this one. */
  force?: boolean
  details?: StatusDetail[]
  tone: "blue" | "green" | "orange" | "red"
  /** The sheet can be changed: a phone keeps room for the first change, so that the days do not move under the finger. */
  editing?: boolean
  /** What was changed here, on the first line for the same reason. */
  edits?: ReactNode
  children?: ReactNode
}) {
  const notes = Children.toArray(children)
  const TagIcon = status && tagIcons[status]
  return (
    <div className={styles.bar} data-tone={tone} data-editing={editing || undefined}>
      <div className={styles.line}>
        <span className={styles.who}>{who}</span>
        {status && TagIcon ? <strong className={styles.tag} data-status={status}><TagIcon size={20} aria-hidden="true" />{title}</strong>
          : title && <span>{title}</span>}
        {force && <strong className={styles.tag} data-status="force"><CircleCheck size={20} aria-hidden="true" />{forceText}</strong>}
        {details.map((detail) => <span key={detail.join("")} className={styles.detail} data-minor={edits && status !== "returned" ? "" : undefined}>
          {detail[0]}{detail[1] && <b>{detail[1]}</b>}{detail[2]}</span>)}
        {edits}
      </div>
      {notes.length > 0 && <div className={styles.line}>{notes}</div>}
    </div>
  )
}

/** One thing to mind: urgent has to be dealt with, lack is a shortage, mind is to look at, info only tells. With a list, which is
 * too long for the line, it opens a window that names them all. */
export function StatusNote({ level, icon, more, list, children }: {
  level: "urgent" | "lack" | "mind" | "info"
  /** changed: the orange edge that changed days have. */
  icon: keyof typeof noteIcons | "changed"
  /** Left out on a phone while the sheet is edited. */
  more?: string
  list?: NoteGroup[]
  children: ReactNode
}) {
  const NoteIcon = icon === "changed" ? undefined : noteIcons[icon]
  const face = <>
    {NoteIcon ? <NoteIcon size={18} aria-hidden="true" /> : <i className={styles.edge} aria-hidden="true" />}
    <span>{children}{more && <span className={styles.more}>{more}</span>}</span></>
  if (!list) return <span className={styles.note} data-level={level}>{face}</span>
  return (
    <Dialog presentation="auto">
      <DialogTrigger render={<Button />} className={styles.note} data-level={level}>{face}
        <span className={styles.open}>查看<ChevronRight size={18} aria-hidden="true" /></span></DialogTrigger>
      {/* The sheet behind it takes no keys, such as Ctrl+Z, while the list is read. */}
      <DialogContent className={approval.dialog} initialFocus="content" onKeyDown={(event) => event.stopPropagation()}>
        <DialogTitle className={styles.listTitle}>{children}</DialogTitle>
        <dl className={styles.list}>{list.map(([name, items]) => <div key={name}>
          <dt>{name}</dt><dd>{items.map((item, index) => <span key={index}>{item}</span>)}</dd></div>)}</dl>
        <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral"><X size={17} aria-hidden="true" /><span>關閉</span></DialogClose>
      </DialogContent>
    </Dialog>
  )
}
