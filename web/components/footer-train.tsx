"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRef } from "react"
import styles from "./site-footer.module.css"

gsap.registerPlugin(useGSAP)

/** The train pulls in once per visit; coming back to the home page finds it at rest. */
let arrived = false

/**
 * The high-speed train on the footer's viaduct. On the home page it drives in the first time the footer comes into
 * view, unless reduced motion is preferred; elsewhere it simply stands there.
 */
export function FooterTrain({ arrives = false }: { arrives?: boolean }) {
  const train = useRef<SVGGElement>(null)

  useGSAP((_, contextSafe) => {
    const el = train.current
    if (!arrives || !el || !contextSafe) return
    const media = gsap.matchMedia()
    media.add("(prefers-reduced-motion: no-preference)", () => {
      if (arrived) {
        gsap.set(el, { autoAlpha: 1 })
        return
      }
      const drive = contextSafe(() => {
        arrived = true
        gsap.fromTo(el, { x: -1150, autoAlpha: 1 }, { x: 0, duration: 5, ease: "power3.out" })
      })
      const observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        drive()
      }, { threshold: 0.35 })
      observer.observe(el.ownerSVGElement?.parentElement ?? el)
      return () => observer.disconnect()
    })
    return () => media.revert()
  }, { dependencies: [arrives], revertOnUpdate: true })

  return (
    <svg className={styles.track} viewBox="0 0 1920 210" aria-hidden="true" focusable="false">
      <g ref={train} className={arrives ? styles.arriving : undefined}>
        <path d="M560 98V78a8 8 0 0 1 8-8h446c34 0 62 10 82 28z" fill="#fff" />
        <path d="M560 91h524l12 7H560z" fill="#e2783f" />
        <path d="M560 87h518l6 4H560z" fill="#2c3d50" />
        <path d="M1034 74c16 2 30 6 41 12h-36z" fill="#2c3d50" />
        {Array.from({ length: 21 }, (_, i) => <rect key={i} x={574 + i * 21} y="76" width="13" height="7" rx="2" fill="#7fa3cc" />)}
        <path d="M716 70v28M872 70v28" stroke="#b9c8d6" strokeWidth="2" />
      </g>
    </svg>
  )
}
