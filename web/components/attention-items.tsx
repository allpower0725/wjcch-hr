"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useId, useRef, type ReactNode } from "react"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { ChevronsDownUp, ChevronsUpDown, type LucideIcon } from "lucide-react"
import type { Tone } from "../lib/attendance"
import { splitAttention } from "../lib/attention-items"
import buttons from "./action-button.module.css"
import panel from "./roster-workspace.module.css"
import look from "./punch-corrections.module.css"
import styles from "./attention-items.module.css"

gsap.registerPlugin(useGSAP)

/**
 * 待處理事項: what the 關注標籤 of the page's card counts, one AttentionItem each, at the top of the page. Hidden when
 * nothing waits; a long list folds after the first few.
 */
export function AttentionList({ title = "待處理事項", unit = "件", children }: {
  title?: string
  unit?: string
  children: ReactNode[]
}) {
  const root = useRef<HTMLElement>(null)
  // A page can have two of these lists.
  const heading = useId()
  const [shown, folded] = splitAttention(children)

  useGSAP(() => {
    if (!root.current) return
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-attention-list] > li", {
        y: 8, opacity: 0, duration: 0.34, stagger: 0.06, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root })

  if (!children.length) return null
  return (
    <section ref={root} className={`${panel.panel} ${look.section} ${styles.attention}`} aria-labelledby={heading}>
      <div className={look.heading}>
        <h2 id={heading} className={look.title}>{title}</h2>
        <span className={`${panel.count} ${styles.count}`}>{children.length} {unit}</span>
      </div>
      <ul className={look.items} data-attention-list>{shown}</ul>
      {folded.length > 0 && (
        <Collapsible className={styles.more}>
          <CollapsiblePanel hiddenUntilFound>
            <ul className={`${look.items} ${styles.folded}`}>{folded}</ul>
          </CollapsiblePanel>
          <CollapsibleTrigger className={buttons.basic} data-tone="neutral">
            {(state) => state.open
              ? <><ChevronsDownUp size={18} aria-hidden="true" /><span>收合<span className="sr-only">其餘 {folded.length} {unit}</span></span></>
              : <><ChevronsUpDown size={18} aria-hidden="true" /><span>顯示其餘 {folded.length} {unit}</span></>}
          </CollapsibleTrigger>
        </Collapsible>
      )}
    </section>
  )
}

/** One thing that waits: what it is, why it is listed, and the button that deals with it. */
export function AttentionItem({ icon: Icon, title, badges, tags, meta, reason, reasonLabel = "退回原因", action, children }: {
  icon: LucideIcon
  title: string
  badges: { label: string; tone: Tone }[]
  /** List items shown after the badges, such as what overtime is exchanged for. */
  tags?: ReactNode
  meta?: ReactNode
  /** Why a returned request came back, or what else the label says. */
  reason?: string | null
  reasonLabel?: string
  action?: ReactNode
  children?: ReactNode
}) {
  return (
    <li className={look.item} data-tone={badges.some((badge) => badge.tone === "issue") ? "issue" : undefined}
      data-wide={action ? undefined : "true"}>
      <span className={look.itemIcon}><Icon size={20} aria-hidden="true" /></span>
      <div className={look.itemBody}>
        <h3 className={look.itemTitle}>{title}</h3>
        <ul className={look.badges}>
          {badges.map((badge) => <li key={badge.label} className={look.badge} data-tone={badge.tone}>{badge.label}</li>)}
          {tags}
        </ul>
        {meta && <p className={look.itemMeta}>{meta}</p>}
        {reason && <p className={styles.reason}>{reasonLabel}：{reason}</p>}
        {children}
      </div>
      {action && <div className={look.itemAction}>{action}</div>}
    </li>
  )
}
