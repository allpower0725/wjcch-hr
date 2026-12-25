"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowRight, ShieldCheck } from "lucide-react"
import { withoutLiffAutoLogin } from "../lib/liff-entry"
import { LineBinding } from "./auth-client"
import { LoadingFeedback } from "./loading-state"
import { Notice } from "./notice"

/** The LINE sign-in of a shared computer: LINE verifies the person in full each time, and nothing of them stays here. */
export function LineWebLogin({ returnTo, autoLogin, problem, detail, attempts, tunnel, pilot, scenario }: {
  returnTo: string
  autoLogin: boolean
  /** What went wrong the last time, already worded. */
  problem?: string
  detail?: string
  /** LINE has verified someone not bound yet, who has this many tries left to match their employee data. */
  attempts?: number
  tunnel: boolean
  pilot: boolean
  scenario: string
}) {
  const [opening, setOpening] = useState(false)
  const opened = useRef(false)
  const binding = attempts !== undefined

  function open() {
    setOpening(true)
    window.location.assign(`/api/line/login?${new URLSearchParams({ returnTo })}`)
  }

  useEffect(() => {
    // Earlier versions left LINE tokens in the browser.
    try {
      for (const key of Object.keys(localStorage)) if (key.startsWith("LIFF_STORE:")) localStorage.removeItem(key)
    } catch {
      // Storage is blocked, so there is nothing to remove.
    }
    // Going back, or loading the page again, shows this page's button and not the last answer.
    const plain = new URL(withoutLiffAutoLogin(window.location.href))
    for (const name of ["problem", "attempts"]) plain.searchParams.delete(name)
    window.history.replaceState(window.history.state, "", plain)
    if (autoLogin && !binding && !opened.current) {
      opened.current = true
      open()
    }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setOpening(false) }
    addEventListener("pageshow", restored)
    return () => removeEventListener("pageshow", restored)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page was opened with
  }, [])

  if (binding) {
    return <LineBinding database tunnel={tunnel} pilot={pilot} scenario={scenario} returnTo={returnTo} verifiedAttempts={attempts} />
  }

  const message = opening ? "正在開啟 LINE 驗證…" : undefined
  return (
    <div className="auth-card" aria-busy={opening}>
      <LoadingFeedback message={message} />
      <div className="auth-heading">
        <span className="auth-icon"><ShieldCheck aria-hidden="true" /></span>
        <h1>LINE 身分驗證</h1>
        <p>以手機 LINE 掃描 QR Code，或改用電子郵件登入。電腦每次登入都要重新驗證。</p>
      </div>
      <div role="alert" aria-atomic="true">
        {problem && <Notice tone="error" text={problem} more={detail} />}
      </div>
      {opening ? <p className="form-note">{message}</p> : (
        <button className="button primary" type="button" onClick={open}>
          使用 LINE 驗證<ArrowRight size={18} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
