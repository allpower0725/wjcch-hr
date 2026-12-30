"use client"

import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { useRef } from "react"
import { StationScene } from "./help-art"

gsap.registerPlugin(useGSAP)

/** The station hall; its train pulls in once when the page opens, unless reduced motion is preferred. */
export function StationArrival({ className }: { className?: string }) {
  const root = useRef<HTMLDivElement>(null)
  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from("[data-help-train]", { x: 420, duration: 2.2, ease: "power3.out", clearProps: "transform" })
    })
    return () => media.revert()
  }, { scope: root })
  return <div ref={root} className={className}><StationScene /></div>
}
