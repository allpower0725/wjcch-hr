"use client"

import { createContext, useContext, useState, type FormEvent, type ReactNode } from "react"
import { Button } from "@ui-sdk/react/button"
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxItemIndicator,
  ComboboxLabel, ComboboxList, ComboboxTrigger } from "@ui-sdk/react/combobox"
import { Check, ChevronDown, LogOut, UserRoundCheck, UsersRound } from "lucide-react"
import type { IdentitySwitchView, SwitchPerson } from "../lib/admin-identity"
import { LoadingFeedback } from "./loading-state"
import styles from "./admin-identity.module.css"
import panel from "./roster-workspace.module.css"
import action from "./roster-approval.module.css"

const IdentityContext = createContext("self")
export const useRosterIdentity = () => useContext(IdentityContext)

export function RosterIdentityScope({ view, children }: { view?: IdentitySwitchView; children: ReactNode }) {
  const key = !view ? "self" : "switchId" in view ? view.switchId : "stale"
  return <IdentityContext.Provider value={key}>{children}</IdentityContext.Provider>
}

async function changeIdentity(input: { action: "start"; employeeId: number } | { action: "stop" }) {
  const response = await fetch("/api/admin/identity", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(result?.error || "暫時無法切換驗收身分。")
  }
  window.location.assign("/")
}

export function RosterIdentityBanner({ view, home }: { view: IdentitySwitchView; home: boolean }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const person = "person" in view ? view.person : undefined

  async function stop() {
    if (pending) return
    setPending(true)
    setError("")
    try {
      await changeIdentity({ action: "stop" })
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "暫時無法切回本人。")
      setPending(false)
    }
  }

  return (
    <aside className={styles.banner} aria-label="驗收身分">
      <div className={`site-width ${styles.bannerInner}`}>
        <div className={styles.caption} role="status">
          <UserRoundCheck size={19} aria-hidden="true" />
          {person ? <p><strong>驗收身分</strong> {person.name} · {person.department}</p>
            : <p>{"error" in view ? view.error : "驗收身分已結束。"}</p>}
        </div>
        <Button className={home ? action.homeBannerAction : "basic-button"} onClick={stop} disabled={pending}>
          <LogOut size={16} aria-hidden="true" />切回本人
        </Button>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <LoadingFeedback message={pending ? "正在切回本人…" : undefined} />
      </div>
    </aside>
  )
}

export function IdentitySwitchForm({ people }: { people: SwitchPerson[] }) {
  const [target, setTarget] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const items = people.map((person) => ({ value: String(person.employeeId),
    label: [person.name, person.employeeNo, person.department, person.jobTitle].filter(Boolean).join(" · ") }))

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!target || pending) return
    setPending(true)
    setError("")
    try {
      await changeIdentity({ action: "start", employeeId: Number(target) })
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "暫時無法切換驗收身分。")
      setPending(false)
    }
  }

  return (
    <form className={`${panel.panel} ${styles.form}`} onSubmit={start} aria-busy={pending}>
      <Combobox value={target} onValueChange={setTarget} disabled={pending}>
        <ComboboxLabel className={panel.label}>驗收對象</ComboboxLabel>
        <div className={styles.inputRow}>
          <ComboboxInput className={action.input} placeholder="輸入姓名、員編或單位" />
          <ComboboxTrigger render={<Button />} type="button" className="basic-button basic-button--icon" aria-label="顯示可切換的員工">
            <ChevronDown size={18} aria-hidden="true" />
          </ComboboxTrigger>
        </div>
        <ComboboxContent className={`${panel.options} ${styles.results}`} sideOffset={6} collisionPadding={12}>
          <ComboboxEmpty className={styles.empty}>沒有符合的員工。</ComboboxEmpty>
          <ComboboxList>
            {items.map((item) => <ComboboxItem value={item.value} label={item.label} className={panel.option} key={item.value}>
              <span className={panel.value}>{item.label}</span>
              <ComboboxItemIndicator className={panel.indicator}><Check size={15} aria-hidden="true" /></ComboboxItemIndicator>
            </ComboboxItem>)}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <p className={styles.help}>切換後，班表與簽核依所選員工的權限執行，處理紀錄會保留你的管理者身分。</p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div><Button className="basic-button" data-tone="primary" type="submit" disabled={!target || pending}>
        <UsersRound size={18} aria-hidden="true" />切換驗收身分
      </Button></div>
      <LoadingFeedback message={pending ? "正在切換驗收身分…" : undefined} />
    </form>
  )
}
