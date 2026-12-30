export type Role = "employee" | "unit" | "department" | "executive" | "admin"

export const roleLabels: Record<Role, string> = {
  employee: "一般員工",
  unit: "單位主管",
  department: "部級主管",
  executive: "院級主管",
  admin: "系統管理者",
}

export const attendanceFeature = {
  slug: "attendance", title: "打卡紀錄", description: "比對班表與打卡，查看每日出勤", icon: "clock", group: "personal",
} as const

export const correctionFeature = {
  slug: "corrections", title: "補打卡", description: "列出需補打卡的班次，申請與查看簽核進度", icon: "fingerprint", group: "personal",
} as const

export const leaveFeature = {
  slug: "leave", title: "請假/調班", description: "申請請假、查看特休與補休餘額及簽核進度", icon: "calendarMinus", group: "personal",
} as const

export const overtimeFeature = {
  slug: "overtime", title: "加班申請", description: "申請加班、查看認列時數與簽核進度", icon: "timer", group: "personal",
} as const

export const rosterFeature = {
  slug: "roster", title: "班表編輯", description: "查看與編輯班表、送出簽核", icon: "calendar", group: "personal",
} as const

export const profileFeature = {
  slug: "profile", title: "個人資料", description: "查看聯絡方式、學歷、證照與任職資料", icon: "user", group: "personal",
} as const

export const calendarFeature = {
  slug: "calendar", title: "全院行事曆", description: "查看節日、工時、院內活動與公告", icon: "calendarHeart", group: "personal",
} as const

export const orgChartFeature = {
  slug: "org-chart", title: "組織架構", description: "查看全院單位、主管與同仁分機", icon: "network", group: "personal",
} as const

/** 使用說明 opens without signing in. */
export const helpFeature = {
  slug: "help", title: "使用說明", description: "依想完成的事，查看操作步驟", icon: "help", group: "personal",
} as const

export const rosterApprovalFeature = {
  slug: "approvals", title: "主管簽核", description: "簽核班表與補打卡、查看知會", icon: "clipboard", group: "management",
} as const

export const identitySwitchFeature = {
  slug: "admin/identity", title: "身分切換", description: "以員工或主管身分驗收班表與主管簽核", icon: "users", group: "admin",
} as const

export const dataInitializationFeature = {
  slug: "admin/data-initialization", title: "資料初始化", description: "依功能清除既有紀錄", icon: "database", group: "admin",
} as const

export const shiftTypeSettingsFeature = {
  slug: "admin/shift-types", title: "班別設定", description: "設定預設與各單位的班別", icon: "clock", group: "admin",
} as const

export const lineBindingFeature = {
  slug: "admin/line-bindings", title: "LINE 綁定管理", description: "查看綁定紀錄、解除員工的 LINE 綁定", icon: "link", group: "admin",
} as const

export const featureAccessFeature = {
  slug: "admin/feature-access", title: "功能使用授權", description: "設定各功能的使用人員", icon: "shield", group: "admin",
} as const

export const punchRosterFeature = {
  slug: "admin/punch-roster", title: "卡機名單查核", description: "比對卡機名單與打卡帳號，列出待處理的異常", icon: "scan", group: "admin",
} as const

export const emailLogFeature = {
  slug: "admin/email-log", title: "發信紀錄", description: "查看通知信的寄送結果，或立即檢查並寄出", icon: "mail", group: "admin",
} as const

export const employeeMaintenanceFeature = {
  slug: "employees", title: "員工資料維護", description: "新增與編輯所屬單位員工的資料", icon: "card", group: "management",
} as const

export const unitAttendanceFeature = {
  slug: "unit-attendance", title: "單位出勤", description: "查看所轄同仁每天的出勤", icon: "chart", group: "management",
} as const

export const monthlyReportFeature = {
  slug: "monthly-report", title: "月報與月結", description: "查看同仁每月的班別統計與圖表", icon: "report", group: "management",
} as const

export const features = [
  attendanceFeature,
  correctionFeature,
  leaveFeature,
  overtimeFeature,
  rosterFeature,
  { slug: "requests", title: "我的申請", description: "查看補簽、請假與調班進度", icon: "clipboard", group: "personal" },
  profileFeature,
  unitAttendanceFeature,
  { slug: "directory", title: "人員查詢", description: "查詢授權範圍內的人員資料", icon: "users", group: "management" },
] as const

export type Feature = (typeof features)[number] | typeof calendarFeature | typeof orgChartFeature | typeof helpFeature | typeof rosterApprovalFeature | typeof identitySwitchFeature | typeof dataInitializationFeature
  | typeof shiftTypeSettingsFeature | typeof lineBindingFeature | typeof featureAccessFeature | typeof employeeMaintenanceFeature
  | typeof punchRosterFeature | typeof emailLogFeature | typeof monthlyReportFeature

export function featureForPath(path: string) {
  if (path === "/calendar") return calendarFeature
  if (path === "/org-chart") return orgChartFeature
  if (path === "/help") return helpFeature
  if (path === "/approvals" || path === "/roster/approvals") return rosterApprovalFeature
  if (path === "/employees") return employeeMaintenanceFeature
  if (path === "/monthly-report") return monthlyReportFeature
  if (path === "/admin/identity") return identitySwitchFeature
  if (path === "/admin/data-initialization") return dataInitializationFeature
  if (path === "/admin/shift-types") return shiftTypeSettingsFeature
  if (path === "/admin/line-bindings") return lineBindingFeature
  if (path === "/admin/feature-access") return featureAccessFeature
  if (path === "/admin/punch-roster") return punchRosterFeature
  if (path === "/admin/email-log") return emailLogFeature
  return features.find((feature) => path === `/${feature.slug}`)
}

export function canOpenFeature(role: Role, feature: Feature) {
  switch (feature.group) {
    case "personal": return true
    case "management": return role !== "employee"
    case "admin": return role === "admin"
  }
}
