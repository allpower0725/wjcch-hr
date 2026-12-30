"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useEffect, useRef, useState } from "react"
import { RailTrain } from "./help-art"
import styles from "./help.module.css"

gsap.registerPlugin(useGSAP)

/** The steps as stations beside the text on wide screens; a small train rides along to the step being read. */
export function HelpRail({ stops }: { stops: { id: string; title: string }[] }) {
  const [current, setCurrent] = useState(stops[0].id)
  const root = useRef<HTMLElement>(null)
  const train = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    // The step under a line just below the title bar is the one being read; between two steps the last one stays.
    const observer = new IntersectionObserver((entries) => {
      const reached = entries.find((entry) => entry.isIntersecting)
      if (reached) setCurrent(reached.target.id)
    }, { rootMargin: "-14% 0px -85% 0px" })
    for (const stop of document.querySelectorAll("[data-help-stop]")) observer.observe(stop)
    return () => observer.disconnect()
  }, [])

  useGSAP(() => {
    const link = root.current?.querySelector<HTMLElement>("[aria-current]")
    if (!link || !train.current) return
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    gsap.to(train.current, { y: link.offsetTop, duration: still ? 0 : 0.55, ease: "power2.inOut", overwrite: true })
  }, { scope: root, dependencies: [current] })

  return (
    <nav ref={root} className={styles.rail} aria-label="步驟">
      <span ref={train} className={styles.train} aria-hidden="true"><RailTrain /></span>
      <ol>
        {stops.map((stop) => (
          <li key={stop.id}><a href={`#${stop.id}`} aria-current={stop.id === current ? "step" : undefined}>{stop.title}</a></li>
        ))}
      </ol>
    </nav>
  )
}
