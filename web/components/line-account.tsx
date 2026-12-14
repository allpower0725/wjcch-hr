"use client"

import { useGSAP } from "@gsap/react"
import { Button } from "@ui-sdk/react/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import gsap from "gsap"
import { ExternalLink, X } from "lucide-react"
import Image from "next/image"
import { useRef, useState } from "react"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import draft from "./roster-draft.module.css"
import styles from "./line-account.module.css"

gsap.registerPlugin(useGSAP)

/** The hospital's LINE official account. public/line-qr.svg encodes this exact address; regenerate it if this changes. */
const lineAccountUrl = "https://line.me/R/ti/p/%40460yzrjp"

function LineMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="7.5" fill="#06c755" />
      <path fill="#fff" transform="translate(4.6 4.6) scale(.95)" d="M19.365 9.863c.349 0 .63.285.63.631 0 .345-.281.63-.63.63H17.61v1.125h1.755c.349 0 .63.283.63.63 0 .344-.281.629-.63.629h-2.386c-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63h2.386c.346 0 .627.285.627.63 0 .349-.281.63-.63.63H17.61v1.125h1.755zm-3.855 3.016c0 .27-.174.51-.432.596-.064.021-.133.031-.199.031-.211 0-.391-.09-.51-.25l-2.443-3.317v2.94c0 .344-.279.629-.631.629-.346 0-.626-.285-.626-.629V8.108c0-.27.173-.51.43-.595.06-.023.136-.033.194-.033.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63.345 0 .63.285.63.63v4.771zm-5.741 0c0 .344-.282.629-.631.629-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63.346 0 .628.285.628.63v4.771zm-2.466.629H4.917c-.345 0-.63-.285-.63-.629V8.108c0-.345.285-.63.63-.63.348 0 .63.285.63.63v4.141h1.756c.348 0 .629.283.629.63 0 .344-.282.629-.629.629M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608.391.082.923.258 1.058.59.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645 1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314" />
    </svg>
  )
}

/** The header's LINE button: opens the official account's QR code, with a link for people already on their phone. */
export function LineAccount() {
  const [open, setOpen] = useState(false)
  const code = useRef<HTMLDivElement>(null)

  useGSAP(() => {
    if (!open) return
    const media = gsap.matchMedia()
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from(code.current, {
        scale: 0.92, opacity: 0, duration: 0.36, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { dependencies: [open], revertOnUpdate: true })

  return (
    <Dialog open={open} onOpenChange={setOpen} presentation="auto">
      <DialogTrigger className="line-trigger" aria-label="LINE 官方帳號">
        <LineMark className="line-trigger-mark" />
      </DialogTrigger>
      <DialogContent className={`${draft.dialog} ${styles.dialog}`}>
        <div className={styles.stack}>
          <div className={styles.heading}>
            <LineMark className={styles.mark} />
            <DialogTitle className={draft.dialogTitle}>加入 LINE 官方帳號</DialogTitle>
          </div>
          <DialogDescription className={styles.description}>用 LINE 掃描 QR Code，或直接開啟</DialogDescription>
          <div className={styles.body}>
            <div className={styles.code} ref={code}>
              <Image className={styles.image} src="/line-qr.svg" width={240} height={240} alt="LINE 官方帳號的 QR Code" unoptimized />
              <svg className={styles.corners} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
                <path d="M2 16V9a7 7 0 0 1 7-7h7M84 2h7a7 7 0 0 1 7 7v7M98 84v7a7 7 0 0 1-7 7h-7M16 98H9a7 7 0 0 1-7-7v-7" />
              </svg>
            </div>
          </div>
          <div className={`${shared.formActions} ${styles.actions}`}>
            <DialogClose render={<Button />} className={buttons.basic} data-tone="neutral">
              <X size={18} aria-hidden="true" /><span>關閉</span>
            </DialogClose>
            <a className={buttons.basic} data-tone="primary" href={lineAccountUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={18} aria-hidden="true" /><span>用 LINE 開啟<span className="sr-only">（開新分頁）</span></span>
            </a>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
