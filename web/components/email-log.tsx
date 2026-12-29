"use client"

import { useEffect, useRef, useState } from "react"
import { useGSAP } from "@gsap/react"
import gsap from "gsap"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { Dialog, DialogContent } from "@ui-sdk/react/dialog"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control"
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, CircleAlert, Clock3, ExternalLink, List, MailCheck, MailX,
  MessageCircle, Send,
  type LucideIcon } from "lucide-react"
import { emailLogStatuses, emailLogTime, messageStatusLabels, retryText, runMethod, runOutcome,
  type EmailCheckResult, type EmailLog, type EmailLogError, type EmailLogMessage, type EmailLogMissing, type EmailLogPage,
  type EmailLogRun, type EmailLogStatus } from "../lib/email-log"
import { emailCardLabels, emailCards } from "../lib/email-notifications"
import { EmailLogArt, EmptyMailArt } from "./email-log-art"
import { LoadingFeedback, PortalLink } from "./loading-state"
import { ResultView, type Message } from "./message"
import { Notice } from "./notice"
import buttons from "./action-button.module.css"
import draft from "./roster-draft.module.css"
import panel from "./roster-workspace.module.css"
import shared from "./line-binding-admin.module.css"
import styles from "./email-log.module.css"

gsap.registerPlugin(useGSAP)

const unavailableLog: EmailLogError = { status: 503, error: "暫時無法讀取發信紀錄，請稍後重新載入。" }
const unavailablePage: EmailLogError = { status: 503, error: "暫時無法讀取發信清單，請稍後再試。" }
const unavailableLineTest: EmailLogError = { status: 503, error: "無法確認測試訊息是否已傳出，請先查看 LINE。" }
const unavailableCheck: EmailLogError = { status: 503, error: "無法確認這次檢查是否完成，請重新載入查看檢查紀錄。" }
const statusIcons: Record<EmailLogStatus, LucideIcon> = { all: List, sent: MailCheck, failed: MailX }
const messageIcons: Record<EmailLogMessage["status"], LucideIcon> = { sent: MailCheck, failed: MailX, sending: Clock3 }

async function post<T extends object>(body: object, fallback: EmailLogError): Promise<T | EmailLogError> {
  try {
    const response = await fetch("/api/admin/email-log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const result: T | { error?: unknown } = await response.json()
    if ("error" in result && typeof result.error === "string") return { status: response.status, error: result.error }
    return response.ok ? result as T : fallback
  } catch {
    return fallback
  }
}

/** 發信紀錄: today's figures and 立即檢查, the latest checks, every message newest first and who has no address. */
export function EmailLogView({ initial, initialStatus, canCheck }: {
  initial: EmailLog
  /** Which messages initial lists. */
  initialStatus: EmailLogStatus
  canCheck: boolean
}) {
  const [log, setLog] = useState(initial)
  const [status, setStatus] = useState<EmailLogStatus>(initialStatus)
  const [pending, setPending] = useState<string>()
  const [listError, setListError] = useState<string>()
  const [done, setDone] = useState<Message>()
  const [batch, setBatch] = useState(0)
  const [focusMessage, setFocusMessage] = useState<string>()
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const checkButton = useRef<HTMLButtonElement>(null)
  const lineButton = useRef<HTMLButtonElement>(null)
  // The button the result came from takes the focus back.
  const asked = useRef(checkButton)
  // Which load brought each message in, so only the newly shown ones slide in.
  const [batches, setBatches] = useState<Record<string, number>>({})
  const loads = useRef(0)
  const busy = pending !== undefined
  const latest = log.runs[0]

  useGSAP(() => {
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      const settle = { ease: "power2.out", clearProps: "transform,opacity" }
      gsap.from("[data-stat]", { ...settle, y: 8, opacity: 0, duration: 0.34, stagger: 0.07, delay: 0.1 })
      gsap.from("[data-email-art]", {
        ...settle, scale: 0.88, rotation: -4, opacity: 0, duration: 0.6, ease: "back.out(1.7)", transformOrigin: "50% 60%",
      })
      gsap.from("[data-email-art] [data-art-float]", { ...settle, y: 6, opacity: 0, duration: 0.5, stagger: 0.06, delay: 0.15 })
    })
    return () => media.revert()
  }, { scope: root })

  // A page added by 載入更多, or a new list after a filter, slides up into place.
  useGSAP(() => {
    if (!batch) return
    const media = gsap.matchMedia(root)
    media.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.from(`[data-batch="${batch}"]`, {
        y: 10, opacity: 0, duration: 0.32, stagger: { amount: 0.2 }, ease: "power2.out", clearProps: "transform,opacity",
      })
    })
    return () => media.revert()
  }, { scope: root, dependencies: [batch], revertOnUpdate: true })

  function arrived(messages: EmailLogMessage[]) {
    const load = ++loads.current
    setBatches((current) => ({ ...current, ...Object.fromEntries(messages.map((message) => [message.messageId, load])) }))
    setBatch(load)
  }

  useEffect(() => {
    if (focusMessage === undefined) return
    list.current?.querySelector<HTMLElement>(`[data-message-id="${focusMessage}"]`)?.focus()
    setFocusMessage(undefined)
  }, [focusMessage])

  async function loadMessages(next: EmailLogStatus, before: string | null) {
    setPending("正在讀取發信清單…")
    const result = await post<EmailLogPage>({ action: "messages", status: next, before }, unavailablePage)
    setPending(undefined)
    if ("error" in result) {
      setListError(result.error)
      return
    }
    setListError(undefined)
    setStatus(next)
    arrived(result.messages)
    setLog((current) => ({
      ...current,
      messages: before === null ? result.messages : [...current.messages, ...result.messages],
      nextCursor: result.nextCursor,
    }))
    if (before !== null && result.messages.length) setFocusMessage(result.messages[0].messageId)
  }

  async function testLine() {
    asked.current = lineButton
    setPending("正在傳送 LINE 測試訊息…")
    const result = await post<{ sent: true }>({ action: "lineTest" }, unavailableLineTest)
    setPending(undefined)
    setDone("error" in result ? { tone: "bad", title: "沒有傳出", text: result.error } : { title: "已傳到您的 LINE" })
  }

  async function check() {
    asked.current = checkButton
    setPending("正在檢查並寄送通知信…")
    const result = await post<Exclude<EmailCheckResult, EmailLogError>>({ action: "check" }, unavailableCheck)
    // The figures, checks and messages all change, so the whole page is read again.
    const fresh = await post<EmailLog>({ action: "log", status }, unavailableLog)
    setPending(undefined)
    if (!("error" in fresh)) {
      setLog(fresh)
      setListError(undefined)
      arrived(fresh.messages)
    }
    if ("error" in result) {
      setDone({ tone: "bad", title: "檢查沒有完成", text: result.error })
    } else {
      const note = result.noEmail ? `另有 ${result.noEmail} 件事項的收件人沒有電子郵件，未寄出。` : undefined
      setDone(result.failure ? { tone: "bad", title: "檢查沒有完成", text: <>{result.failure}{note && <><br />{note}</>}</> } : {
        title: "檢查完成", text: note,
        facts: [["找到", `${result.found} 件`], ["寄出", `${result.sent} 封`], ["失敗", `${result.failed} 封`]],
      })
    }
  }

  return (
    <div ref={root} className={styles.layout}>
      <LoadingFeedback message={pending} />

      <section className={`${panel.panel} ${styles.hero}`} aria-labelledby="email-today">
        <div className={styles.heroHead}>
          <h2 id="email-today" className={styles.heroLabel} data-stat>今日已寄出</h2>
          <p className={styles.headline} data-stat><span className={styles.big}>{log.today.sent}</span> 封</p>
        </div>
        <div className={styles.heroDetail}>
          <p className={styles.breakdown} data-stat>
            <span data-level={log.today.failed ? "failed" : undefined}>今日失敗 {log.today.failed} 封</span>
            <span data-level={log.missing.length ? "notice" : undefined}>未留電子郵件 {log.missing.length} 人</span>
          </p>
          <p className={styles.latest} data-stat>
            {latest ? <>
              <span className={styles.latestLabel}>最近一次檢查</span>
              <time dateTime={latest.startedAt}>{emailLogTime(latest.startedAt)}</time>
              <span>{runMethod(latest)}</span>
              <span data-level={latest.failure ? "failed" : undefined}>{runOutcome(latest)}</span>
            </> : "還沒有檢查紀錄。"}
          </p>
        </div>
        <EmailLogArt className={styles.art} />
        {canCheck && (
          <div className={styles.checkRow} data-stat>
            <Button ref={checkButton} className={buttons.basic} data-tone="primary" disabled={busy} focusableWhenDisabled
              onClick={() => void check()}>
              <Send size={18} aria-hidden="true" /><span>立即檢查</span>
            </Button>
            <Button ref={lineButton} className={buttons.basic} data-tone="neutral" disabled={busy} focusableWhenDisabled
              onClick={() => void testLine()}>
              <MessageCircle size={18} aria-hidden="true" /><span>傳 LINE 測試訊息</span>
            </Button>
            <p className={styles.note}>每小時整點自動檢查。立即檢查會馬上寄出尚未通知的事項，和排程相同。</p>
          </div>
        )}
      </section>

      <RunList runs={log.runs} />

      <section className={styles.section} aria-labelledby="email-messages">
        <div className={styles.sectionHead}>
          <h2 id="email-messages" className={styles.sectionTitle}>發信清單</h2>
          <SegmentedControl className={styles.switch} aria-label="信件狀態" value={status} disabled={busy}
            onValueChange={(value) => {
              const next = emailLogStatuses.find((item) => item.value === value)?.value
              if (next && next !== status) void loadMessages(next, null)
            }}>
            {emailLogStatuses.map((item) => {
              const Icon = statusIcons[item.value]
              return (
                <SegmentedControlItem key={item.value} value={item.value}>
                  <Icon size={18} aria-hidden="true" /><span>{item.label}</span>
                </SegmentedControlItem>
              )
            })}
          </SegmentedControl>
        </div>
        {listError && <Notice tone="error" role="alert" text={listError} />}
        <p className={shared.resultCount} role="status">已顯示 {log.messages.length} 封{log.nextCursor ? "，還有更早的信件" : ""}</p>
        {log.messages.length ? (
          <ol ref={list} className={styles.messages} aria-label="發信清單，由新到舊">
            {log.messages.map((message) => (
              <MessageItem key={message.messageId} message={message} batch={batches[message.messageId] ?? 0} />
            ))}
          </ol>
        ) : (
          <div className={styles.empty}>
            <EmptyMailArt className={styles.emptyArt} />
            <p>{status === "all" ? "還沒有寄出的通知信。" : "沒有符合條件的信件。"}</p>
          </div>
        )}
        {log.nextCursor !== null && (
          <Button className={`${buttons.basic} ${shared.more}`} data-tone="neutral" disabled={busy} focusableWhenDisabled
            onClick={() => void loadMessages(status, log.nextCursor)}>
            <ChevronDown size={18} aria-hidden="true" /><span>載入更多</span>
          </Button>
        )}
      </section>

      {log.missing.length > 0 && <MissingList people={log.missing} />}

      <Dialog open={done !== undefined} presentation="auto" onOpenChange={(open) => { if (!open) setDone(undefined) }}>
        <DialogContent className={draft.dialog} finalFocus={() => asked.current.current}>
          <div className={draft.dialogStack}>
            {done && <ResultView closeTone="neutral" message={done} />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** A gray-blue 展開／收合 button for a collapsible; the hidden words say what it opens. */
function ToggleLabel({ open, subject }: { open: boolean; subject: string }) {
  return open
    ? <><ChevronsDownUp size={18} aria-hidden="true" /><span>收合<span className="sr-only">{subject}</span></span></>
    : <><ChevronsUpDown size={18} aria-hidden="true" /><span>展開<span className="sr-only">{subject}</span></span></>
}

function RunList({ runs }: { runs: EmailLogRun[] }) {
  return (
    <Collapsible className={`${panel.panel} ${styles.runs}`}>
      <div className={styles.sectionHead}>
        <h2 className={styles.sectionTitle}>檢查紀錄<span className={styles.count}>最近 {runs.length} 次</span></h2>
        <CollapsibleTrigger className={buttons.basic} data-tone="neutral">
          {(state) => <ToggleLabel open={state.open} subject="檢查紀錄" />}
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel hiddenUntilFound>
        <div className={styles.panelBody}>
          {runs.length ? (
            <ol className={styles.runList} aria-label="檢查紀錄，由新到舊">
              {runs.map((run) => (
                <li key={run.runId} className={styles.run} data-failed={run.failure ? true : undefined}>
                  <div className={styles.runHead}>
                    <time dateTime={run.startedAt}>{emailLogTime(run.startedAt)}</time>
                    <span className={styles.method} data-trigger={run.trigger}>{runMethod(run)}</span>
                  </div>
                  <p className={styles.runOutcome}>
                    {run.failure && <CircleAlert size={16} aria-hidden="true" />}{runOutcome(run)}
                  </p>
                  {run.noEmail > 0 && <p className={styles.runNote}>另有 {run.noEmail} 件事項的收件人沒有電子郵件</p>}
                </li>
              ))}
            </ol>
          ) : <p className={shared.empty}>還沒有檢查紀錄。</p>}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}

function MessageItem({ message, batch }: { message: EmailLogMessage; batch: number }) {
  const Icon = messageIcons[message.status]
  const retry = retryText(message)
  const { recipient } = message
  const cards = emailCards(message.items)
  const when = message.sentAt ?? message.createdAt
  return (
    <li className={styles.message} data-message-id={message.messageId} data-status={message.status} data-batch={batch}
      tabIndex={-1}>
      <div className={styles.messageHead}>
        <span className={styles.status} data-status={message.status}>
          <Icon size={16} aria-hidden="true" />{messageStatusLabels[message.status]}
        </span>
        <time dateTime={when}>{emailLogTime(when)}</time>
      </div>
      <h3 className={styles.recipient}>
        {recipient.name}<span className={shared.number}>{recipient.employeeNo}</span>
        {recipient.unit && <span className={styles.unit}>{recipient.unit}</span>}
      </h3>
      <dl className={styles.facts}>
        <div><dt>收件地址</dt><dd>{message.address}</dd></div>
        <div><dt>主旨</dt><dd>{message.subject ?? "未記錄主旨"}</dd></div>
        {retry && <div><dt>重試</dt><dd>{retry}</dd></div>}
        {message.error && <div data-level="failed"><dt>失敗原因</dt><dd>{message.error}</dd></div>}
      </dl>
      {cards.length > 0 && (
        <Collapsible className={styles.contents}>
          <CollapsibleTrigger className={`${buttons.basic} ${styles.contentsToggle}`} data-tone="neutral">
            {(state) => <ToggleLabel open={state.open} subject={`${recipient.name}的信件內容（${cards.length} 件）`} />}
          </CollapsibleTrigger>
          <CollapsiblePanel hiddenUntilFound>
            <ul className={styles.items} aria-label={`信中 ${cards.length} 件事項`}>
              {cards.map((card, index) => (
                <li key={index} className={styles.item}>
                  <span className={styles.kind}>{emailCardLabels[card.kind]}</span>
                  <span className={styles.itemTitle}>{card.who}</span>
                  <PortalLink className={styles.itemLink} href={card.path} prefetch={false}>
                    開啟這件<span className="sr-only">：{card.title}</span>
                  </PortalLink>
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </li>
  )
}

function MissingList({ people }: { people: EmailLogMissing[] }) {
  return (
    <section className={styles.section} aria-labelledby="email-missing">
      <h2 id="email-missing" className={styles.sectionTitle}>未留電子郵件<span className={styles.count}>{people.length} 人</span></h2>
      <p className={styles.note}>這些人有事項在等待，但員工資料沒有電子郵件，所以收不到通知。補上電子郵件後，下一次檢查就會寄出。</p>
      <ul className={shared.cards}>
        {people.map((person) => (
          <li key={person.employeeId}>
            <article className={shared.card} aria-label={`${person.name}（${person.employeeNo}）`}>
              <header>
                <h3>{person.name}<span className={shared.number}>{person.employeeNo}</span></h3>
                <span className={styles.waiting}>等待 {person.items} 件</span>
              </header>
              {person.unit && <p className={shared.meta}>{person.unit}</p>}
              <footer>
                <PortalLink className={buttons.basic} data-tone="neutral" prefetch={false}
                  href={`/employees?employee=${person.employeeId}&from=email-log`}>
                  <ExternalLink size={18} aria-hidden="true" />
                  <span>開啟員工資料<span className="sr-only">：{person.name}（{person.employeeNo}）</span></span>
                </PortalLink>
              </footer>
            </article>
          </li>
        ))}
      </ul>
    </section>
  )
}
