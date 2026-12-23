"use client"

import { useState } from "react"
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@ui-sdk/react/alert-dialog"
import { Button } from "@ui-sdk/react/button"
import { Trash2 } from "lucide-react"
import {
  initializationSummary, initializationTables, initializationTotal, type InitializationCounts, type InitializationResult,
} from "../lib/data-initialization"
import { LoadingFeedback } from "./loading-state"
import actions from "./action-button.module.css"
import styles from "./data-initialization.module.css"

const formatCount = new Intl.NumberFormat("zh-TW")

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
        setMessage({ text: `班表、申請與簽核已初始化，共清除 ${formatCount.format(initializationTotal(result.counts))} 筆紀錄。` })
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
    <section className={styles.section} aria-labelledby="initialize-title">
      <h2 id="initialize-title">班表、申請與簽核</h2>
      <p>目標環境為<strong>{environment}</strong>。清除範圍為全院、所有月份，包含已生效的班表與已核准的申請。</p>
      <table className={styles.counts}>
        <caption>將清除的筆數</caption>
        <thead><tr><th scope="col">紀錄類型</th><th scope="col">筆數</th></tr></thead>
        <tbody>
          {initializationSummary(counts).map((line) => (
            <tr key={line.title}>
              <th scope="row">
                {line.title}
                {line.parts.length > 0 && (
                  <span className={styles.parts}>
                    {line.parts.map((part) => `${part.name} ${formatCount.format(part.count)}`).join("、")}
                  </span>
                )}
              </th>
              <td>{formatCount.format(line.total)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr><th scope="row">合計</th><td>{formatCount.format(total)}</td></tr></tfoot>
      </table>
      <p>個人資料的修改申請、員工與組織、LINE 綁定、班別設定、行事曆及原始打卡都會保留。</p>
      <LoadingFeedback message={pending ? "正在初始化班表、申請與簽核…" : undefined} />
      <div>
        <div role="status" aria-atomic="true">
          {message && <p className={`notice ${message.error ? "error" : "info"}`}>{message.text}</p>}
        </div>
        <AlertDialog onOpenChange={(open, details) => {
          if (!open && details.returnValue === "confirm" && !pending && total > 0) void initialize()
        }}>
          <AlertDialogTrigger render={<Button />} className={actions.basic} data-tone="danger" disabled={pending || total === 0}>
            <Trash2 size={18} aria-hidden="true" />初始化班表、申請與簽核
          </AlertDialogTrigger>
          <AlertDialogContent className={styles.dialog}>
            <AlertDialogTitle render={<h1 />}>確認初始化班表、申請與簽核</AlertDialogTitle>
            <AlertDialogDescription render={<div />} className={styles.description}>
              <p>即將清除{environment}內全院、所有月份的班表、補打卡、請假、調班、加班及其簽核紀錄，以及特休與補休起始餘額、發信紀錄，共 {formatCount.format(total)} 筆。</p>
              <p>個人資料的修改申請、員工資料與原始打卡會保留。</p>
              <p>清除後須由人事重新輸入特休起始餘額，同仁才能申請特休；補休從 0 重新累計，原有的時數也須重新輸入。請先完成備份，若需復原，須從備份還原。</p>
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
