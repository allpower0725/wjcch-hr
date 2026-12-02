"use client"

import { useRef, useState } from "react"
import { useGSAP } from "@gsap/react"
import { Button } from "@ui-sdk/react/button"
import gsap from "gsap"
import { Pause, Play } from "lucide-react"
import panel from "./roster-workspace.module.css"
import styles from "./roster-approval.module.css"

gsap.registerPlugin(useGSAP)

export function ApprovalInboxCount({ count }: { count: number }) {
  const badge = useRef<HTMLSpanElement>(null)
  const ring = useRef<HTMLSpanElement>(null)
  const [paused, setPaused] = useState(false)
  const actionLabel = paused ? "恢復件數脈動" : "暫停件數脈動"
  const Icon = paused ? Play : Pause

  useGSAP(() => {
    const target = badge.current
    const outline = ring.current
    if (paused || !target || !outline) return

    const media = gsap.matchMedia()
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const pulse = gsap.fromTo(outline, { scale: 1, opacity: 0.9 }, {
        scale: 1.42,
        opacity: 0,
        duration: 1.1,
        ease: "power1.out",
        repeat: -1,
        repeatDelay: 0.45,
        paused: true,
        immediateRender: false,
      })
      const observer = new IntersectionObserver(([entry]) => {
        pulse.paused(!entry.isIntersecting)
      })
      observer.observe(target)

      return () => observer.disconnect()
    })
    return () => media.revert()
  }, { scope: badge, dependencies: [paused], revertOnUpdate: true })

  return (
    <span className={styles.inboxCount} data-motion-paused={paused || undefined}>
      <Button className={styles.inboxMotionControl} aria-label={actionLabel} title={actionLabel}
        onClick={() => setPaused((previous) => !previous)}>
        <Icon size={18} aria-hidden="true" />
      </Button>
      <span className={`${panel.count} ${styles.inboxBadge}`} ref={badge}>
        {count} 件
        <span className={styles.inboxPulse} ref={ring} aria-hidden="true" />
      </span>
    </span>
  )
}
