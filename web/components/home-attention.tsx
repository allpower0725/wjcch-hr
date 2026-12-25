"use client"

import { createContext, useContext, useEffect, useState, type ReactNode } from "react"
import type { ProgressCard } from "../lib/approval-progress"
import { parseHomeAttention, type HomeAttention } from "../lib/home-attention"
import { backgroundHeader } from "../lib/session-policy"

/** The least time between two reads, so switching back and forth between apps does not ask again each time. */
const refreshGap = 30_000

const AttentionContext = createContext<HomeAttention>({})

/**
 * 關注標籤: reads what waits behind the home page cards once the page shows, and again when the page comes back into
 * view, so the page never waits for the count. A failed read keeps what is shown and says nothing.
 */
export function HomeAttentionProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [attention, setAttention] = useState<HomeAttention>({})

  useEffect(() => {
    if (!enabled) return
    let last = -Infinity
    let request: AbortController | undefined
    const load = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < refreshGap) return
      last = Date.now()
      request?.abort()
      request = new AbortController()
      fetch("/api/home-attention", { credentials: "same-origin", cache: "no-store", headers: backgroundHeader, signal: request.signal })
        .then((response) => (response.ok ? response.json() : undefined))
        .then((body: unknown) => {
          if (body !== undefined) setAttention(parseHomeAttention(body))
        })
        .catch(() => undefined)
    }
    // A page restored from the back-forward cache shows what it had when it was left.
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) load()
    }
    load()
    document.addEventListener("visibilitychange", load)
    addEventListener("pageshow", restored)
    return () => {
      request?.abort()
      document.removeEventListener("visibilitychange", load)
      removeEventListener("pageshow", restored)
    }
  }, [enabled])

  return <AttentionContext value={attention}>{children}</AttentionContext>
}

export const useHomeAttention = () => useContext(AttentionContext)

/**
 * Tells the server that the page behind a card counting what changed since it was last opened has been opened, so that
 * part of its label is gone on the way back; `until` is when the page read its 簽核進度更新. Sent once, at low priority, and finished even if the page is left
 * at once; a failure only leaves the label as it was.
 */
export function AttentionSeen({ feature, until }: { feature: "calendar"; until?: undefined } | { feature: ProgressCard; until: string }) {
  useEffect(() => {
    fetch("/api/home-attention", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seen: feature, until }),
      keepalive: true,
      priority: "low",
    }).catch(() => undefined)
  }, [feature, until])
  return null
}
