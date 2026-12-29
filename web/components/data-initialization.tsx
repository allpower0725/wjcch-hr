"use client"

import { useState } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { CalendarDays, Check, ClipboardList, Hourglass, Mail, MessageCircle, ShieldCheck, Stamp, Trash2, type LucideIcon } from "lucide-react"
import {
  initializationSummary, initializationTables, initializationTotal, type InitializationCounts, type InitializationGroup,
  type InitializationResult,
} from "../lib/data-initialization"
import { LoadingFeedback } from "./loading-state"
import { Notice } from "./notice"
import { ConfirmHead } from "./message"
import actions from "./action-button.module.css"
import styles from "./data-initialization.module.css"

const formatCount = new Intl.NumberFormat("zh-TW")
const icons: Record<InitializationGroup, LucideIcon> = {
  班表與班表簽核: CalendarDays,
  "補打卡、請假、調班與加班": ClipboardList,
  上列申請的簽核紀錄: Stamp,
  特休與補休起始餘額: Hourglass,
  發信紀錄: Mail,
  "LINE 通知紀錄": MessageCircle,
}
const kept = ["員工與組織", "個人資料的修改申請", "LINE 綁定", "班別設定", "行事曆", "原始打卡"]

export function DataInitialization({ initialCounts, environment }: { initialCounts: InitializationCounts; environment: string }) {
  const [counts, setCounts] = useState(initialCounts)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean }>()
  const total = initializationTotal(counts)

  async function initialize() {
    setMessage(undefined)
    setPending(true)
    try {
      const response = await fetch("/api/admin/data-initialization", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "all", expected: counts }),
      })
      const result: InitializationResult = await response.json()
      if ("error" in result) {
        if (result.counts) setCounts(result.counts)
        setMessage({ text: result.error, error: true })
      } else if (response.ok && result.counts) {
        setCounts(Object.fromEntries(initializationTables.map((table) => [table, 0])) as InitializationCounts)
        setMessage({ text: `班表、申請與簽核已初始化。共清除 ${formatCount.format(initializationTotal(result.counts))} 筆紀錄。` })
      } else {
        throw new Error("Unavailable initialization result")
      }
    } catch {
      setMessage({ text: "暫時無法取得初始化結果，請重新載入確認目前的筆數。", error: true })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className={styles.page}>
      <section className={styles.summary} aria-label="初始化摘要">
        <div>
          <p className={styles.total}>將清除 <strong>{formatCount.format(total)}</strong> 筆紀錄</p>
          <p className={styles.scope}><strong>{environment}</strong>，全院、所有月份，包含已生效的班表與已核准的申請</p>
        </div>
        <AlertDialog onOpenChange={(open, details) => {
          if (!open && details.returnValue === "confirm" && !pending && total > 0) void initialize()
        }}>
          <AlertDialogTrigger render={<Button />} className={actions.basic} data-tone="danger" disabled={pending || total === 0}>
            <Trash2 size={18} aria-hidden="true" />初始化班表、申請與簽核
          </AlertDialogTrigger>
          <AlertDialogContent className={styles.dialog}>
            <ConfirmHead alert icon={Trash2} message={{ tone: "bad", title: "確認初始化班表、申請與簽核",
              facts: [["環境", environment], ["範圍", "全院、所有月份"], ["清除", `${formatCount.format(total)} 筆紀錄`]],
              text: <>
                <p>班表、補打卡、請假、調班、加班及其簽核紀錄，以及特休與補休起始餘額、發信紀錄與 LINE 通知紀錄<strong>都會清除</strong>。個人資料的修改申請、員工資料與原始打卡會保留。</p>
                <p>清除後須由人事重新輸入特休起始餘額，同仁才能申請特休；補休從 0 重新累計，原有的時數也須重新輸入。</p>
                <p><strong>請先完成備份</strong>，若需復原，須從備份還原。</p>
              </> }} />
            <div className={styles.actions}>
              <AlertDialogClose className={actions.basic} data-tone="neutral">取消</AlertDialogClose>
              <AlertDialogClose className={actions.basic} data-tone="danger" value="confirm">
                <Trash2 size={18} aria-hidden="true" />確認清除
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </section>
      <LoadingFeedback message={pending ? "正在初始化班表、申請與簽核…" : undefined} />
      <div role="status" aria-atomic="true" className={styles.result}>
        {message && <Notice tone={message.error ? "error" : "done"} text={message.text} />}
      </div>
      <div className={styles.groups}>
        {initializationSummary(counts).map((group) => {
          const Icon = icons[group.title]
          return (
            <article key={group.title} className={styles.group}>
              <header>
                <span className={styles.icon}><Icon size={22} aria-hidden="true" /></span>
                <h2>{group.title}</h2>
                <p><strong>{formatCount.format(group.total)}</strong> 筆</p>
              </header>
              {group.parts.length > 0 ? (
                <dl>
                  {group.parts.map((part) => (
                    <div key={part.name}><dt>{part.name}</dt><dd>{formatCount.format(part.count)}</dd></div>
                  ))}
                </dl>
              ) : <p className={styles.empty}>沒有紀錄</p>}
            </article>
          )
        })}
      </div>
      <section className={styles.kept} aria-labelledby="initialize-kept">
        <h2 id="initialize-kept"><ShieldCheck size={22} aria-hidden="true" />會保留</h2>
        <ul>{kept.map((name) => <li key={name}><Check size={18} aria-hidden="true" />{name}</li>)}</ul>
      </section>
    </div>
  )
}
