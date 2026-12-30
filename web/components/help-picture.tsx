"use client"

import type { CSSProperties } from "react"
import Image from "next/image"
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog"
import { Maximize2, X } from "lucide-react"
import type { ShotFile } from "../lib/help"
import styles from "./help.module.css"

/** The numbered markers, over the picture they were measured on. The numbers repeat in the list beside it. */
function Marked({ name, alt, file, eager = false }: { name: string; alt: string; file: ShotFile; eager?: boolean }) {
  return (
    <span className={styles.marked}>
      <Image src={`/help/${name}.webp`} alt={alt} width={file.width} height={file.height} unoptimized loading={eager ? "eager" : "lazy"} />
      {file.marks.map(([x, y, width, height], index) => (
        <span key={index} className={styles.mark} aria-hidden="true" data-edge={y < 4 ? "top" : undefined}
          style={{ insetInlineStart: `${x}%`, insetBlockStart: `${y}%`, inlineSize: `${width}%`, blockSize: `${height}%` }}><i>{index + 1}</i></span>
      ))}
    </span>
  )
}

/** A picture of the system; pressing it opens it at full size, where a phone can scroll around it. */
export function HelpPicture({ name, alt, file, width, eager }: { name: string; alt: string; file: ShotFile; width: number; eager: boolean }) {
  return (
    <Dialog>
      <DialogTrigger className={styles.picture} aria-label={`放大圖片：${alt}`}>
        <Marked name={name} alt="" file={file} eager={eager} />
        <span className={styles.zoom} aria-hidden="true"><Maximize2 size={20} /></span>
      </DialogTrigger>
      <DialogContent className={styles.viewer} style={{ "--shot-width": `${width}px` } as CSSProperties}>
        <div className={styles.viewerBar}>
          <DialogTitle className={styles.viewerTitle}>{alt}</DialogTitle>
          <DialogClose className={styles.viewerClose} aria-label="關閉圖片"><X size={22} aria-hidden="true" /></DialogClose>
        </div>
        <div className={styles.viewerBody} tabIndex={0} role="region" aria-label={alt}>
          <div><Marked name={name} alt={alt} file={file} eager /></div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
