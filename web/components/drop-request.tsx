"use client"

import { useRef, useState, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogTrigger } from "@ui-sdk/react/dialog"
import { ArrowLeft, CircleX } from "lucide-react"
import { LoadingFeedback } from "./loading-state"
import { ConfirmHead, ResultView, type Message } from "./message"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"

/**
 * 取消申請 on a request that was returned: the applicant closes it for good instead of sending it again. Every page that
 * takes requests uses it, each with its own post.
 */
export function DropAction({ noun, endpoint, facts, move, kept, closeTone, finalFocus, post, onDone }: Pick<Message, "facts" | "move"> & {
  /** What is cancelled, such as 請假申請. */
  noun: string
  /** Where the form goes without JavaScript. */
  endpoint: string
  /** What stays as it is, when that is not plain. */
  kept?: string
  closeTone?: "primary" | "neutral"
  /** Where focus goes afterwards, since the button leaves the page with the request. */
  finalFocus?: string
  post(): Promise<object>
  onDone(): void
}) {
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState("")
  const formError = useRef<HTMLParagraphElement>(null)
  const safe = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    setError("")
    if (done) onDone()
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending) return
    setSending(true)
    const result = await post()
    setSending(false)
    if ("error" in result) {
      setError(String(result.error))
      requestAnimationFrame(() => formError.current?.focus())
      return
    }
    setDone(true)
  }

  let content: ReactNode
  if (done) content = <ResultView closeTone={closeTone} message={{ tone: "back", title: `已取消${noun}`, facts, move,
    text: <>{kept && <><strong>{kept}</strong>，</>}需要時可以另提新申請</> }} />
  else content = <>
    <ConfirmHead icon={CircleX} message={{ tone: "back", title: `確認取消${noun}`, facts, move,
      text: <p>取消後<strong>不能再重新送出這一件</strong>，需要時可以另提新申請。{kept && `${kept}。`}</p> }} />
    <form className={draft.form} method="post" action={endpoint} onSubmit={send} aria-busy={sending}>
      <div className={draft.fields}>
        {error && <Notice tone="error" ref={formError} tabIndex={-1} role="alert" text={error} />}
      </div>
      <div className={shared.formActions}>
        <DialogClose ref={safe} render={<Button focusableWhenDisabled />} className={buttons.basic} data-tone="neutral" disabled={sending}>
          <ArrowLeft size={18} aria-hidden="true" /><span>返回</span>
        </DialogClose>
        <Button type="submit" className={buttons.basic} data-tone="neutral" disabled={sending} focusableWhenDisabled>
          <CircleX size={18} aria-hidden="true" /><span>確認取消申請</span>
        </Button>
      </div>
    </form>
  </>

  return (
    <Dialog open={open} presentation="auto" dismissible={!sending} onOpenChange={(next) => {
      if (sending) return
      if (next) setOpen(true)
      else close()
    }}>
      <LoadingFeedback message={sending ? `正在取消${noun}…` : undefined} />
      <DialogTrigger render={<Button />} className={buttons.basic} data-tone="neutral">
        <CircleX size={18} aria-hidden="true" /><span>取消申請</span>
      </DialogTrigger>
      <DialogContent className={draft.dialog} initialFocus={() => safe.current} finalFocus={done ? finalFocus : undefined}>
        <div className={draft.dialogStack}>{content}</div>
      </DialogContent>
    </Dialog>
  )
}

/** Why a returned request can only be cancelled: its day is past, or it came back too long ago. */
export const OnlyDrop = ({ past }: { past?: string }) =>
  <Notice tone="info" text={past ?? "退回已超過 30 天"} more="這件不能再重新送出，需要時可以另提新申請" />
