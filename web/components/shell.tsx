import Image from "next/image"
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover"
import { ChevronDown, UserRound, X } from "lucide-react"
import type { ReactNode } from "react"
import type { IdentitySwitchView } from "../lib/admin-identity"
import { roleLabels, type Role } from "../lib/features"
import { RosterIdentityBanner, RosterIdentityScope } from "./admin-identity-controls"
import { LogoutButton } from "./auth-client"
import { PortalLink } from "./loading-state"

export type PortalEmployee = {
  employeeNo: string
  name: string
  department: string
  role: Role
  scope: string
}

function AccountInfo({ employee, home }: { employee: PortalEmployee; home: boolean }) {
  return (
    <Popover openOnHover delay={200} closeDelay={180} presentation="auto">
      <PopoverTrigger className={home ? "account-trigger" : "basic-button basic-button--icon"}>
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
          <PopoverClose className={home ? "account-close" : "basic-button basic-button--icon"} aria-label="關閉個人資訊">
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
      </PopoverContent>
    </Popover>
  )
}

export function AppShell({ children, employee, hosted = false, database = false, identitySwitch, home = false }: {
  children: ReactNode
  employee: PortalEmployee | null
  hosted?: boolean
  database?: boolean
  identitySwitch?: IdentitySwitchView
  home?: boolean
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
            <AccountInfo employee={employee} home={home} />
            <LogoutButton database={database} home={home} />
          </div>}
        </div>
      </header>
      {identitySwitch && <RosterIdentityBanner view={identitySwitch} home={home} />}
      <RosterIdentityScope view={identitySwitch}>{children}</RosterIdentityScope>
      <footer className="site-footer site-width">
        <span>人力資源管理系統</span>
        <span>{hosted ? "院內人資測試環境" : "本機測試環境 · 使用合成資料"}</span>
      </footer>
    </>
  )
}
