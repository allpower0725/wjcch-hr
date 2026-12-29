"use client"

import { useEffect, useRef, useState } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Check, Clock, LogOut, RotateCw } from "lucide-react"
import { backgroundHeader, countdown, idleMinutes, idleWarningMinutes, nextEnd, parseSessionTimeLeft, sessionHours, type SessionEnd } from "../lib/session-policy"
import { stopLeaveWarning } from "../lib/leave-warning"
import { LoadingFeedback } from "./loading-state"
import { ConfirmHead } from "./message"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"

const channelName = "hr-sign-in"
const reasonKey = "hr-signed-out"
const warnFrom = idleWarningMinutes * 60

// This tab's own channel hears its announcement too, and must not reload while the page is on its way elsewhere.
let leaving = false

/** Tells this browser's other tabs that the person signed out. This tab goes to the sign-in page by itself. */
export function announceSignOut() {
  leaving = true
  stopLeaveWarning()
  const channel = new BroadcastChannel(channelName)
  channel.postMessage(null)
  channel.close()
}

/** Loads the page again, which shows whoever is signed in now, or the sign-in page. What is on screen goes at once. */
function startOver(reason?: SessionEnd) {
  document.documentElement.style.visibility = "hidden"
  stopLeaveWarning()
  try {
    if (reason) sessionStorage.setItem(reasonKey, reason)
  } catch {
    // Without storage, only the explanation on the sign-in page is missing.
  }
  window.location.reload()
}

/**
 * 閒置登出 on the page. The server decides when a sign-in ends; this warns five minutes before, clears the screen when it
 * has ended, and keeps the browser's tabs and restored pages on the person who is signed in.
 */
export function SessionWatch({ employeeNo, onSignOut }: { employeeNo: string; onSignOut(): Promise<void> }) {
  const [warning, setWarning] = useState<{ by: SessionEnd; left: number } | null>(null)
  const [message, setMessage] = useState<string>()
  const [failed, setFailed] = useState(false)
  const keep = useRef<HTMLButtonElement>(null)
  const watch = useRef<{ stay(): Promise<void>; acknowledge(): void }>(null)

  useEffect(() => {
    let active = true
    let timer: number | undefined
    let end: { at: number; by: SessionEnd } | undefined
    // The server's answer inside the last five minutes: another tab may have contacted it since this page did.
    let confirmed = false
    let acknowledged = false
    const channel = new BroadcastChannel(channelName)

    async function ask(method: "GET" | "POST") {
      const over = end !== undefined && end.at <= Date.now()
      let status = 0
      let body: unknown
      try {
        const response = await fetch("/api/session", { method, credentials: "same-origin", cache: "no-store",
          headers: method === "GET" ? backgroundHeader : undefined, signal: AbortSignal.timeout(10_000) })
        status = response.status
        body = await response.json()
      } catch {
        // Unreachable: decided below by the time already known.
      }
      if (!active) return false
      const left = status === 200 ? parseSessionTimeLeft(body) : undefined
      if (left?.employeeNo === employeeNo) {
        const { seconds, by } = nextEnd(left)
        end = { at: Date.now() + seconds * 1000, by }
        confirmed = seconds <= warnFrom
        document.documentElement.style.visibility = ""
        return true
      }
      // Signed out, someone else signed in, or past the end without an answer: nothing stays on screen.
      if (status === 401 || left || over) startOver(over ? end?.by : undefined)
      return false
    }

    async function tick() {
      window.clearTimeout(timer)
      const left = () => end ? (end.at - Date.now()) / 1000 : -1
      if (!end || left() <= 0 || (left() <= warnFrom && !confirmed)) await ask("GET")
      if (!active) return
      window.clearTimeout(timer)
      const showing = end !== undefined && confirmed && left() > 0 && left() <= warnFrom && !(end.by === "session" && acknowledged)
      setWarning(showing && end ? { by: end.by, left: left() } : null)
      const wait = end ? left() - (confirmed ? 0 : warnFrom) : 60
      timer = window.setTimeout(() => void tick(), showing ? 1000 : Math.min(60, Math.max(1, wait)) * 1000)
    }

    watch.current = {
      async stay() {
        const extended = await ask("POST")
        if (active && !extended) setFailed(true)
        await tick()
      },
      acknowledge() {
        acknowledged = true
        void tick()
      },
    }

    leaving = false
    channel.onmessage = ({ data }) => { if (data !== employeeNo && !leaving) startOver() }
    channel.postMessage(employeeNo)
    // Timers stop while a computer sleeps, so look again as soon as the page is back.
    const back = () => { if (document.visibilityState === "visible") void tick() }
    // The back button can bring back a page as it was left: hide it until the server says it is still this person's.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      document.documentElement.style.visibility = "hidden"
      void ask("GET").then((current) => { if (active && !current) startOver() })
    }
    document.addEventListener("visibilitychange", back)
    addEventListener("pageshow", restored)
    void tick()
    return () => {
      active = false
      window.clearTimeout(timer)
      channel.close()
      document.removeEventListener("visibilitychange", back)
      removeEventListener("pageshow", restored)
    }
  }, [employeeNo])

  async function run(label: string, work: () => Promise<void> | undefined, leaving = false) {
    setMessage(label)
    setFailed(false)
    try {
      await work()
      if (leaving) return
    } catch {
      setFailed(true)
    }
    setMessage(undefined)
  }

  const fixed = warning?.by === "session"
  return <>
    <LoadingFeedback message={message} />
    <AlertDialog open={warning !== null && message === undefined} onOpenChange={(open, details) => {
      if (open) return
      if (details.returnValue === "sign-out") void run("正在登出…", onSignOut, true)
      else if (fixed) watch.current?.acknowledge()
      else void run("正在延長登入…", () => watch.current?.stay())
    }}>
      <AlertDialogContent className={`${draft.dialog} ${draft.summaryDialog}`} initialFocus={() => keep.current}>
        <ConfirmHead alert icon={Clock} message={{
          title: fixed ? "登入即將到期" : "即將自動登出",
          facts: [["剩餘時間", <span key="left" role="timer" aria-live="off">{countdown(warning?.left ?? 0)}</span>]],
          text: fixed
            ? <p>每次登入最長 {sessionHours} 小時，時間到須重新登入。請先儲存，未儲存的內容<strong>不會保留</strong>。</p>
            : <p>閒置滿 {idleMinutes} 分鐘會自動登出，未儲存的內容<strong>不會保留</strong>。</p>,
        }} />
        {failed && <Notice tone="error" role="alert" text="暫時無法連線，請再試一次。" />}
        <div className={draft.actions}>
          <AlertDialogClose render={<Button />} className={buttons.basic} data-tone="neutral" value="sign-out">
            <LogOut size={18} aria-hidden="true" /><span>登出</span>
          </AlertDialogClose>
          <AlertDialogClose ref={keep} render={<Button />} className={buttons.basic} data-tone="primary" data-fill value="stay">
            {fixed ? <Check size={18} aria-hidden="true" /> : <RotateCw size={18} aria-hidden="true" />}<span>{fixed ? "知道了" : "繼續使用"}</span>
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </>
}

const reasons: Record<SessionEnd, string> = {
  idle: `閒置超過 ${idleMinutes} 分鐘，已自動登出。請重新登入。`,
  session: `登入已滿 ${sessionHours} 小時，請重新登入。`,
}

/** On the sign-in page, why the last sign-in ended by itself. Shown once. */
export function SignedOutNotice() {
  const [reason, setReason] = useState<SessionEnd>()
  useEffect(() => {
    try {
      const kept = sessionStorage.getItem(reasonKey)
      sessionStorage.removeItem(reasonKey)
      if (kept === "idle" || kept === "session") setReason(kept)
    } catch {
      // Nothing to explain without storage.
    }
  }, [])
  return <div role="status" className="signed-out">{reason && <Notice tone="info" text={reasons[reason]} />}</div>
}
