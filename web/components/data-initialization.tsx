"use client"

import { useState } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Trash2 } from "lucide-react"
import { rosterInitializationTables, type RosterInitializationCounts, type RosterInitializationResult } from "../lib/data-initialization"
import { LoadingFeedback } from "./loading-state"
import actions from "./action-button.module.css"
import styles from "./data-initialization.module.css"

const rosterTables = Object.keys(rosterInitializationTables) as (keyof RosterInitializationCounts)[]
const formatCount = new Intl.NumberFormat("zh-TW")

export function RosterInitialization({ initialCounts, environment }: { initialCounts: RosterInitializationCounts; environment: string }) {
  const [counts, setCounts] = useState(initialCounts)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean }>()
  const hasRecords = rosterTables.some((table) => counts[table] > 0)

  async function initialize() {
    setMessage(undefined)
    setPending(true)
    try {
      const response = await fetch("/api/admin/data-initialization", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "roster", expected: counts }),
      })
      const result: RosterInitializationResult = await response.json()
      if ("error" in result) {
        if (result.counts) setCounts(result.counts)
        setMessage({ text: result.error, error: true })
      } else if (response.ok && result.counts) {
        const removed = rosterTables.reduce((total, key) => total + result.counts[key], 0)
        setCounts(Object.fromEntries(rosterTables.map((key) => [key, 0])) as RosterInitializationCounts)
        setMessage({ text: `班表與簽核已初始化，共清除 ${formatCount.format(removed)} 筆紀錄。` })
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
    <section className={styles.section} aria-labelledby="initialize-roster-title">
      <h2 id="initialize-roster-title">班表與簽核</h2>
      <p>目標環境為<strong>{environment}</strong>。清除範圍為全院、所有月份，包含草稿、送件歷程及已生效的正式班表。</p>
      <table className={styles.counts}>
        <caption>目前資料筆數</caption>
        <thead><tr><th scope="col">紀錄類型</th><th scope="col">筆數</th></tr></thead>
        <tbody>
          {rosterTables.map((table) => (
            <tr key={table}><th scope="row">{rosterInitializationTables[table]}</th><td>{formatCount.format(counts[table])}</td></tr>
          ))}
        </tbody>
      </table>
      <LoadingFeedback message={pending ? "正在初始化班表與簽核…" : undefined} />
      <div>
        <div role="status" aria-atomic="true">
          {message && <p className={`notice ${message.error ? "error" : "info"}`}>{message.text}</p>}
        </div>
        <AlertDialog onOpenChange={(open, details) => {
          if (!open && details.returnValue === "confirm" && !pending && hasRecords) void initialize()
        }}>
          <AlertDialogTrigger render={<Button />} className={actions.basic} data-tone="danger" disabled={pending || !hasRecords}>
            <Trash2 size={18} aria-hidden="true" />初始化班表與簽核
          </AlertDialogTrigger>
          <AlertDialogContent className={styles.dialog}>
            <AlertDialogTitle render={<h1 />}>確認初始化班表與簽核</AlertDialogTitle>
            <AlertDialogDescription>
              即將清除{environment}內全院、所有月份的班表和簽核紀錄，包含已生效的班表。請先完成備份，清除後若需復原，須從備份還原。
            </AlertDialogDescription>
            <div className={styles.actions}>
              <AlertDialogClose className={actions.basic} data-tone="neutral">取消</AlertDialogClose>
              <AlertDialogClose className={actions.basic} data-tone="danger" value="confirm">
                <Trash2 size={18} aria-hidden="true" />確認清除
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </section>
  )
}
