import type { ComponentProps } from "react"
import { CircleAlert, CircleCheck, Info } from "lucide-react"
import { noticeParts, withoutStop } from "../lib/notice"

const icons = { info: Info, done: CircleCheck, error: CircleAlert }

/** What a message says: its lead in bold and the rest below it. Text is split at its first full stop unless more is given. */
export function NoticeText({ text, more }: { text: string; more?: string }) {
  const parts = more === undefined ? noticeParts(text) : { lead: text, more: withoutStop(more) }
  return <span className="notice-text"><strong>{parts.lead}</strong>{parts.more && <span>{parts.more}</span>}</span>
}

/** A message on a page or in a form: done for what succeeded, error for what went wrong, info for the rest. */
export function Notice({ tone, text, more, className, ...props }: {
  tone: keyof typeof icons
  text: string
  more?: string
} & Omit<ComponentProps<"p">, "children">) {
  const Icon = icons[tone]
  return (
    <p {...props} className={`notice ${tone === "error" ? "error" : "info"}${className ? ` ${className}` : ""}`}>
      <Icon size={18} aria-hidden="true" /><NoticeText text={text} more={more} />
    </p>
  )
}
