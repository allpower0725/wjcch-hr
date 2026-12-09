"use client"

import { useTransition } from "react"
import { useRouter } from "next/navigation"
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/react/accordion"
import { Button } from "@ui-sdk/react/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible"
import { ChevronRight, CircleCheck, RefreshCw, Search, UserRound } from "lucide-react"
import { clockText, describeFinding, elapsed, groupFindings, levelCounts, levelLabels, rosterTime, type Finding,
  type FindingView, type Level, type PunchDevice, type PunchRosterCheck } from "../lib/punch-roster"
import { LoadingFeedback, PortalLink } from "./loading-state"
import buttons from "./action-button.module.css"
import shared from "./line-binding-admin.module.css"
import maintenance from "./employee-maintenance.module.css"
import panel from "./roster-workspace.module.css"
import styles from "./punch-roster-check.module.css"

/** The read-only check: device status, then each check with findings, then the checks that found nothing. */
export function PunchRosterCheckView({ check }: { check: PunchRosterCheck }) {
  const router = useRouter()
  const [refreshing, startRefresh] = useTransition()
  const { checkedAt, devices, suggestedAccount, findings } = check
  const counts = levelCounts(findings)
  const { found, clear } = groupFindings(findings)
  const context = { devices, suggestedAccount }

  return (
    <div className={shared.layout}>
      <LoadingFeedback message={refreshing ? "正在重新檢查卡機名單…" : undefined} />
      <section className={`${panel.panel} ${styles.summary}`} aria-labelledby="punch-roster-summary">
        <div className={styles.summaryHead}>
          <h2 id="punch-roster-summary" className={styles.sectionTitle}>查核結果</h2>
          <Button className={buttons.basic} data-tone="primary" disabled={refreshing} focusableWhenDisabled
            onClick={() => startRefresh(() => router.refresh())}>
            <RefreshCw size={18} aria-hidden="true" /><span>重新檢查</span>
          </Button>
        </div>
        <dl className={styles.stats} role="status">
          <div data-level={counts.action ? "action" : undefined}><dt>需處理</dt><dd>{counts.action} 項</dd></div>
          <div><dt>提醒</dt><dd>{counts.notice} 項</dd></div>
          <div><dt>檢查時間</dt><dd><time dateTime={checkedAt}>{rosterTime(checkedAt)}</time></dd></div>
          <div><dt>下一個可用帳號</dt><dd>{suggestedAccount ?? "已用完"}</dd></div>
        </dl>
        <p className={styles.note}>
          這裡只讀取資料，不會修改。建議由上而下處理：先確認卡機連線，再處理帳號對照，最後核對姓名與日期。處理後按「重新檢查」，已解決的項目就不再列出。
        </p>
      </section>

      <section className={styles.section} aria-labelledby="punch-roster-devices">
        <h2 id="punch-roster-devices" className={styles.sectionTitle}>卡機狀態</h2>
        {devices.length ? (
          <ul className={shared.cards}>
            {devices.map((device) => (
              <li key={device.id}>
                <DeviceCard device={device} checkedAt={checkedAt}
                  level={worst(findings.filter((item) => "device" in item && item.device === device.id))} />
              </li>
            ))}
          </ul>
        ) : <p className={shared.empty}>沒有啟用中的卡機。</p>}
      </section>

      <section className={styles.section} aria-labelledby="punch-roster-findings">
        <h2 id="punch-roster-findings" className={styles.sectionTitle}>待處理項目</h2>
        {found.length ? (
          // Checks that need action start open; a new check result opens them again.
          <Accordion key={checkedAt} className={styles.groups} multiple hiddenUntilFound
            defaultValue={found.filter((group) => group.actions).map((group) => group.code)}>
            {found.map((group) => (
              <AccordionItem key={group.code} value={group.code} className={styles.group}>
                <AccordionHeader className={maintenance.disclosureHeading}>
                  <AccordionTrigger className={`${maintenance.disclosure} ${styles.groupTrigger}`}>
                    <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
                    <span className={styles.groupTitle}>{group.title}</span>
                    <span className={styles.groupCounts}>
                      {group.actions > 0 && <span className={styles.badge} data-level="action">需處理 {group.actions}</span>}
                      {group.notices > 0 && <span className={styles.badge} data-level="notice">提醒 {group.notices}</span>}
                    </span>
                  </AccordionTrigger>
                </AccordionHeader>
                <AccordionPanel className={styles.groupPanel}>
                  <div className={styles.groupBody}>
                    <p className={styles.rule}>{group.rule}</p>
                    <ul className={shared.cards}>
                      {group.findings.map((finding, index) => (
                        <li key={index}><FindingCard finding={finding} view={describeFinding(finding, context)} /></li>
                      ))}
                    </ul>
                  </div>
                </AccordionPanel>
              </AccordionItem>
            ))}
          </Accordion>
        ) : (
          <p className={styles.allClear}><CircleCheck size={20} aria-hidden="true" />所有檢查都沒有發現問題。</p>
        )}
      </section>

      {clear.length > 0 && (
        <Collapsible className={panel.panel}>
          <h2 className={maintenance.disclosureHeading}>
            <CollapsibleTrigger className={maintenance.disclosure}>
              <ChevronRight className={maintenance.disclosureIcon} size={20} aria-hidden="true" />
              沒有發現問題的檢查（{clear.length} 項）
            </CollapsibleTrigger>
          </h2>
          <CollapsiblePanel hiddenUntilFound>
            <ul className={styles.clearList}>
              {clear.map((group) => (
                <li key={group.code}>
                  <CircleCheck className={styles.clearIcon} size={18} aria-hidden="true" />
                  <span><strong>{group.title}</strong>：{group.rule}</span>
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </div>
  )
}

function worst(items: Finding[]): Level | undefined {
  if (items.some((item) => item.level === "action")) return "action"
  return items.length ? "notice" : undefined
}

function DeviceCard({ device, checkedAt, level }: { device: PunchDevice; checkedAt: string; level?: Level }) {
  const reported = device.userCount !== null && device.userCount !== device.listedCount ? `（卡機回報 ${device.userCount} 人）` : ""
  const facts = [
    { label: "最後回報", value: device.lastSeenAt
      ? `${elapsed(device.lastSeenAt, checkedAt)}（${rosterTime(device.lastSeenAt)}）` : "從未連線" },
    { label: "名單同步", value: device.usersSyncedAt ? rosterTime(device.usersSyncedAt) : "尚未同步" },
    { label: "名單人數", value: `${device.listedCount} 人${reported}` },
    { label: "打卡紀錄", value: `已保存 ${device.savedCount} 筆${device.recordCount === null ? "" : `，卡機 ${device.recordCount} 筆`}` },
    { label: "時鐘", value: device.clockOffset === null ? "未回報" : clockText(device.clockOffset) },
  ]
  return (
    <article className={shared.card}>
      <header>
        <h3 className={styles.cardTitle}>{device.name}</h3>
        <span className={styles.badge} data-level={level ?? "ok"}>{level ? levelLabels[level] : "正常"}</span>
      </header>
      <Facts facts={facts} />
    </article>
  )
}

function FindingCard({ finding, view }: { finding: Finding; view: FindingView }) {
  return (
    <article className={`${shared.card} ${styles.finding}`} data-level={finding.level}>
      <header>
        <h4 className={styles.cardTitle}>
          {view.heading}{view.subheading && <span className={shared.number}>{view.subheading}</span>}
        </h4>
        <span className={styles.badge} data-level={finding.level}>{levelLabels[finding.level]}</span>
      </header>
      <Facts facts={view.facts} />
      <p className={styles.block}><strong className={styles.blockLabel}>可能原因</strong>{view.cause}</p>
      <div className={styles.block}>
        <strong className={styles.blockLabel}>處理方式</strong>
        <ol className={styles.steps}>{view.steps.map((step) => <li key={step}>{step}</li>)}</ol>
      </div>
      {view.links.length > 0 && (
        <footer>
          {view.links.map((link) => (
            <PortalLink key={link.href} className={buttons.basic} data-tone="primary" href={link.href} prefetch={false}>
              {link.kind === "employee" ? <UserRound size={18} aria-hidden="true" /> : <Search size={18} aria-hidden="true" />}
              <span>{link.label}{link.kind === "employee"
                ? <span className={styles.linkHint}>{link.hint}</span>
                : <span className="sr-only">，{link.hint}</span>}</span>
            </PortalLink>
          ))}
        </footer>
      )}
    </article>
  )
}

function Facts({ facts }: { facts: { label: string; value: string }[] }) {
  return (
    <dl className={styles.facts}>
      {facts.map((fact, index) => <div key={index}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
    </dl>
  )
}
