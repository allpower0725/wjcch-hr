import Image from "next/image"
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { ArrowRight, ChevronDown, UserRound, X } from "lucide-react"
import type { ReactNode } from "react"
import type { IdentitySwitchView } from "../lib/admin-identity"
import { roleLabels, type Role } from "../lib/features"
import { RosterIdentityBanner, RosterIdentityScope } from "./admin-identity-controls"
import { LogoutButton } from "./auth-client"
import { LineAccount } from "./line-account"
import { PortalLink } from "./loading-state"
import { SiteFooter } from "./site-footer"

export type PortalEmployee = {
  employeeNo: string
  name: string
  department: string
  role: Role
  scope: string
}

function AccountInfo({ employee }: { employee: PortalEmployee }) {
  return (
    <Popover openOnHover delay={200} closeDelay={180} presentation="auto">
      <PopoverTrigger className="account-trigger">
        <UserRound size={21} aria-hidden="true" />
        <span className="sr-only">個人資訊</span>
        <span className="account-trigger-details">
          <strong>{employee.name}</strong>
          <span>{employee.department}</span>
        </span>
        <ChevronDown size={16} className="account-chevron" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent className="account-popover" align="end" sideOffset={8} collisionPadding={12}>
        <div className="account-panel-header">
          <PopoverTitle className="account-title">個人資訊</PopoverTitle>
          <PopoverClose className="account-close" aria-label="關閉個人資訊">
            <X size={20} aria-hidden="true" />
          </PopoverClose>
        </div>
        <div className="account-summary">
          <strong>{employee.name}</strong>
          <span>{employee.department}</span>
        </div>
        <dl className="identity-data">
          <div><dt>員工帳號</dt><dd>{employee.employeeNo}</dd></div>
          <div><dt>權限角色</dt><dd>{roleLabels[employee.role]}</dd></div>
          <div><dt>資料範圍</dt><dd>{employee.scope}</dd></div>
          <div><dt>LINE 綁定</dt><dd><span className="binding-status">已綁定</span></dd></div>
        </dl>
        <PortalLink className="account-link" href="/profile" prefetch={false}>
          <UserRound size={20} aria-hidden="true" /><span>個人資料</span><ArrowRight size={18} aria-hidden="true" />
        </PortalLink>
      </PopoverContent>
    </Popover>
  )
}

export function AppShell({ children, employee, hosted = false, database = false, identitySwitch, footer }: {
  children: ReactNode
  employee: PortalEmployee | null
  hosted?: boolean
  database?: boolean
  identitySwitch?: IdentitySwitchView
  /** The home page's taller footer, with its links once the services behind them are open. */
  footer?: { home: true; links: boolean }
}) {
  return (
    <>
      <a className="skip-link" href="#main-content">跳至主要內容</a>
      <header className="masthead">
        <div className="site-width masthead-inner">
          <PortalLink className="brand" href="/" aria-label="烏日澄清醫院 人力資源管理系統首頁">
            <Image src="/hospital-logo.svg" width={240} height={45} alt="烏日澄清醫院" unoptimized />
            <span className="brand-name">人力資源管理系統</span>
          </PortalLink>
          {employee && <div className="header-actions">
            <LineAccount />
            <AccountInfo employee={employee} />
            <LogoutButton database={database} employeeNo={employee.employeeNo} />
          </div>}
        </div>
      </header>
      {identitySwitch && <RosterIdentityBanner view={identitySwitch} />}
      <RosterIdentityScope view={identitySwitch}>{children}</RosterIdentityScope>
      <SiteFooter {...footer} hosted={hosted} />
    </>
  )
}
