"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Flip } from "gsap/Flip"
import { ArrowRight } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { createParts, usePart, usePrimitive, type PrimitiveHandle } from "@ui-sdk/react/primitive"
import { featureIcons } from "./feature-icons"
import { useHomeAttention } from "./home-attention"
import { PortalLink } from "./loading-state"
import { serviceGrid } from "./service-grid"
import type { Feature } from "../lib/features"
import { attentionText, type AttentionSlug } from "../lib/home-attention"
import { orderBySaved, orderToSave, type HomeSection } from "../lib/home-layout"

gsap.registerPlugin(useGSAP, Flip)

const { Item: ServiceGridItem, Hint: ServiceGridHint } = createParts(serviceGrid, { item: "a", hint: "span" })

/** How long after the last move the order is saved, so a few quick moves save once. */
const saveDelay = 600
const retryDelay = 2000

/**
 * 首頁排序: one home page section's service cards, in the signed-in person's own order. Moving a card saves the new
 * order quietly in the background; the grid itself keeps the shared `.feature-grid` columns at every width.
 */
export function HomeServices({ section, features, saved }: { section: HomeSection; features: Feature[]; saved?: string[] }) {
  const gridRef = useRef<HTMLDivElement>(null)
  const [ranking, setRanking] = useState(saved ?? [])
  const slugs = features.map((feature) => feature.slug)
  const order = useMemo(() => orderBySaved(slugs, ranking), [slugs.join(), ranking]) // eslint-disable-line react-hooks/exhaustive-deps
  const save = useQuietSave(section, saved)
  const bySlug = new Map(features.map((feature) => [feature.slug as string, feature]))
  const attention = useHomeAttention()
  const grid = usePrimitive(serviceGrid, { order, onOrderChange: (next) => { setRanking(next); save(next) } })

  return usePart(grid, "root", {}, {
    ref: gridRef,
    className: "feature-grid",
    children: ({ order: shown }) => (
      <>
        <ReorderMotion grid={grid} order={shown.join()} scope={gridRef} />
        {shown.map((slug) => {
          const feature = bySlug.get(slug)
          if (!feature) return null
          const Icon = featureIcons[feature.icon]
          const count = attention[slug as AttentionSlug] ?? 0
          return (
            <ServiceGridItem key={slug} value={slug} title={feature.title} className="feature-card" data-reveal
              render={<PortalLink href={`/${slug}`} prefetch={false} />}>
              <span className="feature-icon"><Icon size={23} aria-hidden="true" /></span>
              <div>
                <h3>{feature.title}{count > 0 && <span className="sr-only">{attentionText(count, slug as AttentionSlug)}</span>}</h3>
                <p>{feature.description}</p>
              </div>
              <ArrowRight size={18} className="feature-arrow" aria-hidden="true" />
              <AttentionLabel count={count} />
            </ServiceGridItem>
          )
        })}
        <ServiceGridHint className="sr-only">
          可調整卡片順序：按住卡片後拖曳；使用鍵盤時按空白鍵拿起，以方向鍵移動，再按空白鍵放下。
        </ServiceGridHint>
      </>
    ),
  }, "div")
}

/**
 * 關注標籤: the number on a card's top right corner, in the style of a Fomantic UI floating label. It pops in when work
 * appears and gives a small bump when the number changes, unless reduced motion is preferred. Screen readers hear the
 * count after the card's title instead.
 */
function AttentionLabel({ count }: { count: number }) {
  const label = useRef<HTMLSpanElement>(null)
  // The number shown before this one, kept with the render so a repeated effect sees the same change.
  const [change, setChange] = useState({ count, before: 0 })
  if (change.count !== count) setChange({ count, before: change.count })
  const { before } = change

  useGSAP(() => {
    const el = label.current
    if (!el || !count || count === before) return
    const media = gsap.matchMedia()
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (before) gsap.fromTo(el, { scale: 1.2 }, { scale: 1, duration: 0.3, ease: "power2.out", clearProps: "transform" })
      else gsap.from(el, { scale: 0.4, autoAlpha: 0, duration: 0.35, ease: "back.out(2)", clearProps: "transform,opacity,visibility" })
    })
    return () => media.revert()
  }, { dependencies: [count], revertOnUpdate: true })

  if (!count) return null
  return <span ref={label} className="feature-attention" aria-hidden="true">{count}</span>
}

/** Slides the other cards to their new places when the order changes, unless reduced motion is preferred. */
function ReorderMotion({ grid, order, scope }: {
  grid: PrimitiveHandle<typeof serviceGrid>
  order: string
  scope: RefObject<HTMLDivElement | null>
}) {
  const before = useRef<Flip.FlipState | null>(null)
  const running = useRef<gsap.core.Timeline | null>(null)
  const { contextSafe } = useGSAP({ scope })
  const cards = () => [...(scope.current?.querySelectorAll<HTMLElement>(".feature-card:not([data-drag-preview])") ?? [])]

  // The store changes before the page does, so this is the last moment the cards still stand where they were.
  useEffect(() => grid.instance.subscribe(() => {
    before.current = matchMedia("(prefers-reduced-motion: reduce)").matches ? null : Flip.getState(cards())
  }), [grid]) // eslint-disable-line react-hooks/exhaustive-deps

  // The arrow keys find the rows from where the cards stand, so a slide still running finishes before the next key.
  useEffect(() => {
    const el = scope.current
    const finish = () => running.current?.progress(1)
    el?.addEventListener("keydown", finish, true)
    return () => el?.removeEventListener("keydown", finish, true)
  }, [scope])

  const slide = contextSafe((state: Flip.FlipState) => {
    running.current?.progress(1)
    running.current = Flip.from(state, { targets: cards(), duration: 0.28, ease: "power2.out", simple: true })
  })
  const first = useRef(true)
  useLayoutEffect(() => {
    const state = before.current
    before.current = null
    if (first.current) first.current = false
    else if (state) slide(state)
  }, [order]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

/**
 * Saves a section's order without any visible feedback: once the moves pause, again on leaving the page, and once
 * more if the first try fails. The order on screen stays as moved either way.
 */
function useQuietSave(section: HomeSection, saved: string[] | undefined) {
  const state = useRef({ saved, pending: undefined as string[] | undefined, timer: 0, attempt: 0 })

  const send = (slugs: string[], retry: boolean) => {
    const attempt = ++state.current.attempt
    fetch("/api/home-layout", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", keepalive: true,
      body: JSON.stringify({ section, slugs }),
    }).then((response) => {
      if (response.ok) state.current.saved = slugs
      else if (response.status >= 500) throw new Error("save failed")
    }).catch(() => {
      if (retry) window.setTimeout(() => attempt === state.current.attempt && send(slugs, false), retryDelay)
    })
  }
  const flush = () => {
    window.clearTimeout(state.current.timer)
    const slugs = state.current.pending
    state.current.pending = undefined
    if (slugs) send(slugs, true)
  }

  useEffect(() => {
    addEventListener("pagehide", flush)
    return () => {
      removeEventListener("pagehide", flush)
      flush()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return (order: string[]) => {
    state.current.pending = orderToSave(order, state.current.saved)
    window.clearTimeout(state.current.timer)
    state.current.timer = window.setTimeout(flush, saveDelay)
  }
}
