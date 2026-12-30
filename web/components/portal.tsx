import { ArrowLeft, ArrowRight, BadgeCheck, BookOpenText, ChevronDown, ChevronRight, IdCard, MessageCircle, ShieldCheck, UserRound } from "lucide-react"
import { LineBinding } from "./auth-client"
import { AnimatedMain } from "./animated-main"
import { featureIcons } from "./feature-icons"
import { HomeAttentionProvider } from "./home-attention"
import { HomeAnnouncementBoard } from "./home-announcements"
import { HomeScene } from "./home-scene"
import { HomeServices } from "./home-services"
import { LineEntryLink } from "./line-entry-link"
import { PortalLink } from "./loading-state"
import { SignedOutNotice } from "./session-watch"
import { AppShell, type PortalEmployee } from "./shell"
import { attendanceFeature, calendarFeature, canOpenFeature, correctionFeature, dataInitializationFeature, employeeMaintenanceFeature, featureAccessFeature, helpFeature, identitySwitchFeature, leaveFeature, lineBindingFeature, orgChartFeature, overtimeFeature, profileFeature,
  emailLogFeature, monthlyReportFeature, punchRosterFeature, rosterApprovalFeature, rosterFeature, shiftTypeSettingsFeature, unitAttendanceFeature, type Feature } from "../lib/features"
import type { IdentitySwitchView } from "../lib/admin-identity"
import { taipeiDaylight } from "../lib/daylight"
import type { HomeLayout } from "../lib/home-layout"
import type { HomeAnnouncements } from "../lib/hospital-calendar"
import { liffEntryPath } from "../lib/liff-entry"
import { taipeiDate } from "../lib/roster-draft"

type PortalIdentity = { employee: PortalEmployee }

export function HostedLiffLanding({ showEntry = false }: { showEntry?: boolean }) {
  return (
    <AppShell employee={null} hosted>
      <main id="main-content" tabIndex={-1} className="site-width binding-layout">
        <section className="auth-card" aria-labelledby="liff-title">
          <div className="auth-heading">
            <span className="auth-icon"><BadgeCheck aria-hidden="true" /></span>
            <h1 id="liff-title">人資 LIFF 測試入口</h1>
            <p>{showEntry ? "開啟測試入口，以 LINE 帳號驗證登入連線。" : "測試站已就緒，等待設定 LINE 登入測試。"}</p>
          </div>
          {showEntry && (
            <PortalLink className="button primary" href={liffEntryPath("/", true)}>
              前往 LINE 身分驗證<ArrowRight size={18} aria-hidden="true" />
            </PortalLink>
          )}
        </section>
      </main>
    </AppShell>
  )
}

export function PortalEntry({ feature, database = false, hosted = false }: { feature?: Feature; database?: boolean; hosted?: boolean }) {
  const returnTo = feature ? `/${feature.slug}` : "/"
  const lineEntry = `${returnTo}?entry=line`
  const entryLabel = <>
    <MessageCircle size={20} aria-hidden="true" /> {hosted ? "使用 LINE 驗證" : "模擬從 LINE 進入"} <ArrowRight size={19} aria-hidden="true" />
  </>
  return (
    <AppShell employee={null} hosted={hosted}>
      <AnimatedMain className="site-width portal-entry" scene="entry">
        <div className="entry-copy">
          <div className="entry-heading" data-reveal>
            <p className="entry-label"><span />院內員工服務</p>
            <h1>人資工作台</h1>
            <p className="entry-description">
              {feature ? "使用已綁定的 LINE 身分開啟「" + feature.title + "」。" : "使用 LINE 帳號登入人資工作台，使用院內班表服務。"}
            </p>
          </div>
          <SignedOutNotice />
          <div className="entry-actions" data-reveal>
            {database ? <LineEntryLink path={returnTo}>{entryLabel}</LineEntryLink>
              : <PortalLink className="button primary" href={lineEntry}>{entryLabel}</PortalLink>}
            <p className="form-note">首次使用時，請先在 LINE 完成員工身分綁定。</p>
            <PortalLink className="text-link" href="/help" prefetch={false}><BookOpenText size={20} aria-hidden="true" />查看使用說明</PortalLink>
          </div>
          {!database && <details className="demo-scenarios">
            <summary>預覽已綁定的角色 <ChevronDown size={16} aria-hidden="true" /></summary>
            <ul>
              <li><PortalLink href={lineEntry + "&demo=department"}>部級主管 <ArrowRight size={14} aria-hidden="true" /></PortalLink></li>
              <li><PortalLink href={lineEntry + "&demo=executive"}>院級主管 <ArrowRight size={14} aria-hidden="true" /></PortalLink></li>
              <li><PortalLink href={lineEntry + "&demo=admin"}>系統管理者 <ArrowRight size={14} aria-hidden="true" /></PortalLink></li>
            </ul>
          </details>}
        </div>
        <div className="entry-illustration" aria-hidden="true">
          <div className="circuit-orbit" />
          <div className="circuit-axis" />
          <div className="circuit-node node-line"><MessageCircle size={28} strokeWidth={1.65} /></div>
          <div className="circuit-node node-employee"><IdCard size={28} strokeWidth={1.65} /></div>
          <div className="circuit-card">
            <div className="circuit-avatar"><UserRound size={40} strokeWidth={1.4} /></div>
            <div className="circuit-bars"><i /><i /><i /></div>
            <div className="circuit-shield"><ShieldCheck size={29} strokeWidth={1.65} /></div>
          </div>
          <span className="circuit-marker marker-top" />
          <span className="circuit-marker marker-bottom" />
        </div>
      </AnimatedMain>
    </AppShell>
  )
}

export function LineEntry({ scenario, returnTo = "/", database = false }: { scenario: string; returnTo?: string; database?: boolean }) {
  return (
    <AppShell employee={null}>
      <main id="main-content" tabIndex={-1} className="site-width binding-layout">
        <LineBinding key={scenario + returnTo} database={database} scenario={scenario} returnTo={returnTo} />
      </main>
    </AppShell>
  )
}

export function Dashboard({ identity, database = false, hosted = false, showRoster = false, showRosterApproval = false,
  showUnitAttendance = false, showMonthlyReport = false, showEmployeeMaintenance = false, showAdminTools = false, showAttention = false, identitySwitch, announcements, homeLayout = {} }: {
  identity: PortalIdentity
  database?: boolean
  hosted?: boolean
  showRoster?: boolean
  showRosterApproval?: boolean
  showUnitAttendance?: boolean
  showMonthlyReport?: boolean
  showEmployeeMaintenance?: boolean
  showAdminTools?: boolean
  /** Whether the cards read their 關注標籤: only where the counts can be read. */
  showAttention?: boolean
  identitySwitch?: IdentitySwitchView
  announcements?: HomeAnnouncements
  homeLayout?: HomeLayout
}) {
  const { employee } = identity
  const day = Number(taipeiDate().slice(8))
  const management = [
    ...(showRosterApproval ? [rosterApprovalFeature] : []),
    ...(showUnitAttendance ? [unitAttendanceFeature] : []),
    ...(showMonthlyReport ? [monthlyReportFeature] : []),
    ...(showEmployeeMaintenance ? [employeeMaintenanceFeature] : []),
    ...(showAdminTools ? [identitySwitchFeature, dataInitializationFeature, shiftTypeSettingsFeature, lineBindingFeature, featureAccessFeature,
      punchRosterFeature, emailLogFeature] : []),
  ]
  return (
    <AppShell employee={employee} database={database} hosted={hosted} identitySwitch={identitySwitch}
      footer={{ home: true, links: showRoster }}>
      <div className="home">
        <HomeScene time={taipeiDaylight()} />
        <AnimatedMain className="site-width workspace" scene="dashboard">
          <h1 className="sr-only">工作台首頁</h1>
          <HomeAnnouncementBoard data={announcements} />
          <HomeAttentionProvider enabled={showAttention}>
            {showRoster && (
              <section className="features" aria-labelledby="personal-title">
                <h2 id="personal-title">個人服務</h2>
                <HomeServices day={day} section="personal" saved={homeLayout.personal}
                  features={[profileFeature, attendanceFeature, correctionFeature, leaveFeature, overtimeFeature, rosterFeature, calendarFeature, orgChartFeature, helpFeature]} />
              </section>
            )}
            {management.length > 0 && (
              <section className="features" aria-labelledby="management-title">
                <h2 id="management-title">管理服務</h2>
                <HomeServices day={day} section="management" features={management} saved={homeLayout.management} />
              </section>
            )}
          </HomeAttentionProvider>
        </AnimatedMain>
      </div>
    </AppShell>
  )
}

export function FeaturePage({ identity, feature, database = false, hosted = false }: { identity: PortalIdentity; feature: Feature; database?: boolean; hosted?: boolean }) {
  const authorized = canOpenFeature(identity.employee.role, feature)
  const Icon = authorized ? featureIcons[feature.icon] : ShieldCheck

  return (
    <AppShell employee={identity.employee} database={database} hosted={hosted}>
      <AnimatedMain key={feature.slug} className="site-width workspace" scene="feature">
        <nav className="breadcrumbs" aria-label="目前位置">
          <PortalLink href="/">工作台首頁</PortalLink><ChevronRight size={15} aria-hidden="true" />
          <span aria-current="page">{authorized ? feature.title : "權限檢查"}</span>
        </nav>
        {authorized && (
          <div className="notice info entry-notice" data-reveal><BadgeCheck size={20} aria-hidden="true" />
            已以綁定的 LINE 身分開啟「{feature.title}」。
          </div>
        )}
        <section className="feature-panel" data-reveal>
          <span className="feature-icon"><Icon size={24} aria-hidden="true" /></span>
          <h1>{authorized ? feature.title : "您沒有此功能的存取權"}</h1>
          {authorized ? (
            <>
              <p>{feature.description}。此頁為功能入口預覽。</p>
              <dl className="binding-details">
                <div><dt>目前員工</dt><dd>{identity.employee.name} · {identity.employee.employeeNo}</dd></div>
                <div><dt>資料範圍</dt><dd>{feature.group === "personal" ? "本人" : identity.employee.scope}</dd></div>
              </dl>
            </>
          ) : <p>您可以回到工作台，查看目前身分可使用的服務。</p>}
          <PortalLink className="text-link" href="/"><ArrowLeft size={18} aria-hidden="true" />返回工作台</PortalLink>
        </section>
      </AnimatedMain>
    </AppShell>
  )
}
