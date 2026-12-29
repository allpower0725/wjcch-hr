"use client"

import { useEffect, useRef, type RefObject } from "react"

const windows = "[role=dialog], [role=alertdialog]"

/** Lets the back button close a window that fills the screen instead of leaving the page behind it. The window takes a step in the
 * history as it opens; closing it any other way gives the step back. A window on top of it closes first, as Esc would. */
export function useBackClose(open: boolean, { content, stays, close }: {
  /** Anything inside the window. */
  content: string
  /** Answers a request to close: true when the window stays open. */
  stays: RefObject<(() => boolean) | null>
  close(): void
}) {
  const stepped = useRef(false)
  /** Steps this hook takes itself, whose events are not the person going back. */
  const own = useRef(0)
  const latest = useRef(close)
  useEffect(() => { latest.current = close })
  useEffect(() => {
    const back = () => {
      if (own.current > 0) { own.current -= 1; return }
      if (!stepped.current) return
      const stay = () => { own.current += 1; window.history.forward() }
      const top = [...document.querySelectorAll(windows)].at(-1)
      if (top && !top.querySelector(content)) {
        stay()
        const focused = document.activeElement
        ;(focused && top.contains(focused) ? focused : top).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      } else if (stays.current?.()) stay()
      else {
        stepped.current = false
        latest.current()
      }
    }
    window.addEventListener("popstate", back)
    return () => window.removeEventListener("popstate", back)
  }, [content, stays])
  useEffect(() => {
    if (open && !stepped.current) {
      stepped.current = true
      window.history.pushState(null, "", window.location.href)
    } else if (!open && stepped.current) {
      stepped.current = false
      own.current += 1
      window.history.back()
    }
  }, [open])
}
