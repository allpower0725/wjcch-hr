"use client"

import { Fragment, useEffect, useId, useRef, type ReactNode } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { AlertDialogDescription, AlertDialogTitle } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { DialogClose, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog"
import { ArrowLeftRight, ArrowRight, Check, CircleAlert, CircleCheck, Undo2, type LucideIcon } from "lucide-react"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import styles from "./message.module.css"

/** ok: done or about to be; back: taken back, nothing went wrong; bad: failed, or removes something. */
export type MessageTone = "ok" | "back" | "bad"

/** A label with the key value it names; an empty value leaves the row out. */
export type Fact = [label: string, value: ReactNode]

/** Two days a shift moves between: to a day off of one's own, or swapped with a colleague's. */
export type Move = { from: Fact; to: Fact; swapped?: boolean }

/** What a dialog tells: the key facts first, then what follows from them, with the words that matter in <strong>. */
export type Message = { tone?: MessageTone; title: string; facts?: Fact[]; move?: Move; text?: ReactNode }

function KeyFacts({ facts, move }: Pick<Message, "facts" | "move">) {
  const rows = facts?.filter(([, value]) => value) ?? []
  const Arrow = move?.swapped ? ArrowLeftRight : ArrowRight
  return <>
    {move && <div className={styles.moveBox} data-message-part>
      <div className={styles.move}>
        <dl><dt>{move.from[0]}</dt><dd>{move.from[1]}</dd></dl>
        <Arrow size={22} aria-hidden="true" />
        <dl><dt>{move.to[0]}</dt><dd>{move.to[1]}</dd></dl>
      </div>
    </div>}
    {rows.length > 0 && <dl className={styles.facts} data-message-part>
      {rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
    </dl>}
  </>
}

const resultIcons: Record<MessageTone, LucideIcon> = { ok: CircleCheck, back: Undo2, bad: CircleAlert }

/** How something went, in place of the form it was sent from. closeTone keeps the look of the 完成 button of each page. */
export function ResultView({ message, closeTone = "primary" }: { message: Message; closeTone?: "primary" | "neutral" }) {
  const { tone = "ok", title, facts, move, text } = message
  const root = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const description = useId()
  const Icon = resultIcons[tone]
  // The form that had focus is gone; move focus to the way out, which also reads the result.
  useEffect(() => { close.current?.focus() }, [])
  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-message-icon]", { scale: 0.6, opacity: 0, duration: 0.45, ease: "back.out(1.8)", clearProps: "transform,opacity" })
      gsap.from("[data-message-part]", { y: 8, opacity: 0, duration: 0.34, delay: 0.08, stagger: 0.07, ease: "power2.out",
        clearProps: "transform,opacity" })
    })
    return () => media.revert()
  }, { scope: root })

  return (
    <div ref={root} data-message="result" data-tone={tone}>
      <div className={styles.resultHead}>
        <span className={styles.icon} data-message-icon><Icon size={32} aria-hidden="true" /></span>
        <DialogTitle className={styles.title}>{title}</DialogTitle>
      </div>
      <DialogDescription id={description} render={<div />} className={styles.body}>
        <KeyFacts facts={facts} move={move} />
        {text && <p className={tone === "bad" ? styles.failure : styles.next} data-message-part>{text}</p>}
      </DialogDescription>
      <div className={`${shared.formActions} ${styles.actions}`}>
        <DialogClose ref={close} render={<Button />} className={buttons.basic} data-tone={closeTone} aria-describedby={description}>
          <Check size={18} aria-hidden="true" /><span>完成</span>
        </DialogClose>
      </div>
    </div>
  )
}

/** The top of a dialog that asks before it acts: what it is about to do, to what, and what follows. alert is for an alert dialog. */
export function ConfirmHead({ message, icon: Icon, alert, titleId }: {
  message: Message
  icon: LucideIcon
  alert?: boolean
  titleId?: string
}) {
  const { tone = "ok", title, facts, move, text } = message
  const Title = alert ? AlertDialogTitle : DialogTitle
  const Description = alert ? AlertDialogDescription : DialogDescription
  return <div className={styles.confirm} data-message="confirm" data-tone={tone}>
    <div className={styles.confirmHead}>
      <span className={styles.icon}><Icon size={22} aria-hidden="true" /></span>
      <Title className={styles.title} {...(titleId && { id: titleId })}>{title}</Title>
    </div>
    <Description render={<div />} className={styles.body}>
      <KeyFacts facts={facts} move={move} />
      {text && <div className={styles.consequence}>{text}</div>}
    </Description>
  </div>
}

/** Who acts next on a request that was sent, the colleagues who have to agree before the manager, and where to follow it. */
export function NextStep({ waitFor, agreeTo = "", signer, where = "可在「我的申請」查看進度" }: {
  waitFor?: string[]
  agreeTo?: string
  signer?: string | null
  where?: string
}) {
  if (waitFor?.length) return <>接著等<strong>{waitFor.join("、")}</strong>同意{agreeTo}，再由主管簽核<br />{where}</>
  return signer ? <>接著由<strong>{signer}簽核</strong>，{where}</> : where
}

/** A text kept as a string, with the words between ** and ** as its key points. */
export const Emphasis = ({ text }: { text: string }) => text.split("**").map((part, index) =>
  index % 2 ? <strong key={index}>{part}</strong> : part)
