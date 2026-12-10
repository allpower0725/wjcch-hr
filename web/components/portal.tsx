import { ArrowLeft, ArrowRight, BadgeCheck, CalendarDays, CalendarHeart, ChartNoAxesColumnIncreasing, ChevronDown, ChevronRight, ClipboardList, Clock3, Database, Fingerprint, IdCard, Link2, MessageCircle, ScanSearch, ShieldCheck, UserRound, Users } from "lucide-react"
import { LineBinding } from "./auth-client"
import { AnimatedMain } from "./animated-main"
import { HomeAnnouncementBoard } from "./home-announcements"
import { PortalLink } from "./loading-state"
import { AppShell, type PortalEmployee } from "./shell"
import { attendanceFeature, calendarFeature, canOpenFeature, correctionFeature, dataInitializationFeature, employeeMaintenanceFeature, featureAccessFeature, identitySwitchFeature, lineBindingFeature, profileFeature,
  punchRosterFeature, rosterApprovalFeature, rosterFeature, shiftTypeSettingsFeature, type Feature } from "../lib/features"
import type { IdentitySwitchView } from "../lib/admin-identity"
import type { HomeAnnouncements } from "../lib/hospital-calendar"
import { liffEntryPath } from "../lib/liff-entry"

type PortalIdentity = { employee: PortalEmployee }

const featureIcons = {
  clock: Clock3, calendar: CalendarDays, calendarHeart: CalendarHeart, clipboard: ClipboardList, user: UserRound,
  chart: ChartNoAxesColumnIncreasing, users: Users, link: Link2, database: Database, shield: ShieldCheck, card: IdCard,
  scan: ScanSearch, fingerprint: Fingerprint,
}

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
  const lineEntry = database ? liffEntryPath(returnTo, true) : `${returnTo}?entry=line`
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
          <div className="entry-actions" data-reveal>
            <PortalLink className="button primary" href={lineEntry}>
              <MessageCircle size={20} aria-hidden="true" /> {hosted ? "使用 LINE 驗證" : "模擬從 LINE 進入"} <ArrowRight size={19} aria-hidden="true" />
            </PortalLink>
            <p className="form-note">首次使用時，請先在 LINE 完成員工身分綁定。</p>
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

export function LineEntry({ scenario, feature, database = false }: { scenario: string; feature?: Feature; database?: boolean }) {
  return (
    <AppShell employee={null}>
      <main id="main-content" tabIndex={-1} className="site-width binding-layout">
        <LineBinding key={scenario + (feature?.slug ?? "/")} database={database} scenario={scenario} returnTo={feature ? "/" + feature.slug : "/"} />
      </main>
    </AppShell>
  )
}

function FeatureCard({ feature }: { feature: Feature }) {
  const Icon = featureIcons[feature.icon]
  return (
    <PortalLink className="feature-card" href={`/${feature.slug}`}
      prefetch={feature === profileFeature || feature === attendanceFeature || feature === correctionFeature || feature === rosterFeature || feature === calendarFeature || feature === rosterApprovalFeature || feature === identitySwitchFeature ||
        feature === dataInitializationFeature || feature === shiftTypeSettingsFeature || feature === lineBindingFeature ||
        feature === featureAccessFeature || feature === employeeMaintenanceFeature || feature === punchRosterFeature ? false : undefined} data-reveal>
      <span className="feature-icon"><Icon size={23} aria-hidden="true" /></span>
      <div>
        <h3>{feature.title}</h3>
        <p>{feature.description}</p>
      </div>
      <ArrowRight size={18} className="feature-arrow" aria-hidden="true" />
    </PortalLink>
  )
}

export function Dashboard({ identity, database = false, hosted = false, showRoster = false, showRosterApproval = false,
  showEmployeeMaintenance = false, showAdminTools = false, identitySwitch, announcements }: {
  identity: PortalIdentity
  database?: boolean
  hosted?: boolean
  showRoster?: boolean
  showRosterApproval?: boolean
  showEmployeeMaintenance?: boolean
  showAdminTools?: boolean
  identitySwitch?: IdentitySwitchView
  announcements?: HomeAnnouncements
}) {
  const { employee } = identity
  return (
    <AppShell employee={employee} database={database} hosted={hosted} identitySwitch={identitySwitch}>
      <AnimatedMain className="site-width workspace" scene="dashboard">
        <h1 className="dashboard-title">工作台首頁</h1>
        <HomeAnnouncementBoard data={announcements} />
        {showRoster && (
          <section className="features" aria-labelledby="personal-title">
            <h2 id="personal-title">個人服務</h2>
            <div className="feature-grid">
              <FeatureCard feature={profileFeature} />
              <FeatureCard feature={attendanceFeature} />
              <FeatureCard feature={correctionFeature} />
              <FeatureCard feature={rosterFeature} />
              <FeatureCard feature={calendarFeature} />
            </div>
          </section>
        )}
        {(showRosterApproval || showEmployeeMaintenance || showAdminTools) && (
          <section className="features" aria-labelledby="management-title">
            <h2 id="management-title">管理服務</h2>
            {showRosterApproval && <p className="section-note">案件簽核依實際關卡分派。</p>}
            <div className="feature-grid">
              {showRosterApproval && <FeatureCard feature={rosterApprovalFeature} />}
              {showEmployeeMaintenance && <FeatureCard feature={employeeMaintenanceFeature} />}
              {showAdminTools && <FeatureCard feature={identitySwitchFeature} />}
              {showAdminTools && <FeatureCard feature={dataInitializationFeature} />}
              {showAdminTools && <FeatureCard feature={shiftTypeSettingsFeature} />}
              {showAdminTools && <FeatureCard feature={lineBindingFeature} />}
              {showAdminTools && <FeatureCard feature={featureAccessFeature} />}
              {showAdminTools && <FeatureCard feature={punchRosterFeature} />}
            </div>
          </section>
        )}
      </AnimatedMain>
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
