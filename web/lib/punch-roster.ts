/**
 * 卡機名單查核: what hr.admin_punch_roster_check returns, and how the page explains each finding with its likely cause
 * and the steps that clear it. The check only reads; every fix is made in employee maintenance or on the devices.
 */

export type Employment = "active" | "on_leave" | "resigned"
export type Level = "action" | "notice"

export type PunchDevice = {
  id: number
  name: string
  lastSeenAt: string | null
  usersSyncedAt: string | null
  recordCount: number | null
  savedCount: number
  userCount: number | null
  listedCount: number
  clockOffset: number | null
}

export type RosterEmployee = {
  employeeId: number
  employeeNo: string
  name: string
  unit: string | null
  employment: Employment
  hireDate: string | null
  resignDate: string | null
}

export type ListedName = { device: number; name: string | null }
export type PunchSummary = { total: number; firstAt: string; lastAt: string }
export type Candidate = { employee: RosterEmployee; accounts: { account: string; lastPunchAt: string | null }[] }

export type Finding =
  | { check: "device_offline"; level: "action"; device: number; lastSeenAt: string | null }
  | { check: "roster_stale"; level: "action"; device: number; usersSyncedAt: string | null }
  | { check: "clock_drift"; level: "action"; device: number; offset: number }
  | { check: "records_pending"; level: "notice"; device: number; recordCount: number; savedCount: number }
  | { check: "unmapped"; level: "action"; kind: "partial" | "same_name" | "recent" | "idle"; account: string;
    devices: number[]; names: ListedName[]; punches: PunchSummary | null; holders: RosterEmployee[]; candidates: Candidate[] }
  | { check: "unattributed"; level: "notice"; account: string; devices: number[]; recent: number; lastAt: string;
    holders: RosterEmployee[] }
  | { check: "no_account"; level: "action"; employee: RosterEmployee;
    candidates: { account: string; name: string | null; lastPunchAt: string | null }[] }
  | { check: "missing_on_device"; level: "action"; employee: RosterEmployee; account: string; devices: number[] }
  | { check: "split_accounts"; level: "action"; employee: RosterEmployee; accounts: { device: number; account: string }[] }
  | { check: "names_differ"; level: "action"; account: string; names: ListedName[]; employees: RosterEmployee[] }
  | { check: "name_mismatch"; level: Level; kind: "different" | "blank" | "unreadable"; employee: RosterEmployee;
    account: string; names: ListedName[]; lastPunchAt: string | null; owners: RosterEmployee[] }
  | { check: "before_hire"; level: Level; employee: RosterEmployee; account: string; before: number; firstAt: string;
    lastBeforeAt: string; since: number }
  | { check: "resigned_listed"; level: "action"; employee: RosterEmployee; account: string; devices: number[] }
  | { check: "after_resign"; level: "action"; employee: RosterEmployee; account: string; count: number; lastAt: string }

export type CheckCode = Finding["check"]

export type PunchRosterCheck = {
  checkedAt: string
  devices: PunchDevice[]
  suggestedAccount: string | null
  findings: Finding[]
}

export type PunchRosterError = { status: number; error: string }
export type PunchRosterResult = PunchRosterCheck | PunchRosterError

/** Every check in the page's order, with what it looks for. */
export const punchRosterChecks: readonly { code: CheckCode; title: string; rule: string }[] = [
  { code: "device_offline", title: "卡機失聯", rule: "超過 30 分鐘沒有回報狀態。" },
  { code: "roster_stale", title: "名單過舊", rule: "超過 26 小時沒有完整同步使用者名單。" },
  { code: "clock_drift", title: "卡機時鐘誤差", rule: "卡機時間和伺服器相差 60 秒以上。" },
  { code: "records_pending", title: "打卡紀錄未收齊", rule: "卡機上的紀錄筆數多於已保存的筆數。" },
  { code: "unmapped", title: "帳號沒有對照員工", rule: "卡機目前名單上的帳號沒有對照到任何員工。" },
  { code: "unattributed", title: "未歸屬的打卡", rule: "近 60 天的打卡來自卡機名單上已沒有、也沒有對照員工的帳號。" },
  { code: "no_account", title: "需打卡卻沒有帳號", rule: "在職、需打卡的員工在啟用中的卡機都沒有打卡帳號。" },
  { code: "missing_on_device", title: "帳號不在卡機名單", rule: "員工的打卡帳號不在某台卡機的目前名單上。" },
  { code: "split_accounts", title: "各卡機的帳號不一致", rule: "員工在各卡機的帳號不同，或只在部分卡機有帳號。" },
  { code: "names_differ", title: "各卡機的姓名不一致", rule: "同一個帳號在各卡機登錄的姓名不同。" },
  { code: "name_mismatch", title: "卡機姓名與員工不同", rule: "卡機登錄的姓名和對照員工不同、沒有填寫或無法顯示。" },
  { code: "before_hire", title: "到職前已有打卡", rule: "到職 90 天內的員工，打卡帳號在到職日前已有打卡。" },
  { code: "resigned_listed", title: "離職員工仍在卡機", rule: "離職員工的打卡帳號仍在卡機名單上。" },
  { code: "after_resign", title: "離職後仍有打卡", rule: "近 60 天有離職日之後的打卡。" },
]

export const levelLabels: Record<Level, string> = { action: "需處理", notice: "提醒" }
export const employmentLabels: Record<Employment, string> = { active: "在職", on_leave: "留職停薪", resigned: "離職" }

export type CheckGroup = { code: CheckCode; title: string; rule: string; findings: Finding[]; actions: number; notices: number }

/** The checks in order with their findings; checks without findings come last, still in order. */
export function groupFindings(findings: Finding[]) {
  const groups: CheckGroup[] = punchRosterChecks.map((check) => {
    const items = findings.filter((item) => item.check === check.code)
    return { ...check, findings: items, actions: items.filter((item) => item.level === "action").length,
      notices: items.filter((item) => item.level === "notice").length }
  })
  return { found: groups.filter((group) => group.findings.length), clear: groups.filter((group) => !group.findings.length) }
}

export function levelCounts(findings: Finding[]): Record<Level, number> {
  return {
    action: findings.filter((item) => item.level === "action").length,
    notice: findings.filter((item) => item.level === "notice").length,
  }
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

/** A time in Taipei as 2026/12/09 08:30. */
export function rosterTime(value: string) {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}

/** The Taipei date of a time, as 2026/12/09. */
export const rosterDate = (value: string) => rosterTime(value).slice(0, 10)
const plainDate = (value: string | null) => value ? value.replaceAll("-", "/") : "未填"

/** How long ago, in words a person reads at a glance. */
export function elapsed(value: string, now: string) {
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(value)) / 60_000))
  if (minutes < 1) return "剛剛"
  if (minutes < 60) return `${minutes} 分鐘前`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} 小時前`
  return `${Math.floor(hours / 24)} 天前`
}

export function clockText(offset: number) {
  if (offset === 0) return "沒有誤差"
  return `${offset > 0 ? "快" : "慢"} ${Math.abs(offset)} 秒`
}

/** Where employee maintenance opens for a fix, with its back button returning to this page. */
export const employeeLink = (employee: Pick<RosterEmployee, "employeeId">) =>
  `/employees?employee=${employee.employeeId}&from=punch-roster`
export const searchLink = (query: string) => `/employees?q=${encodeURIComponent(query)}&from=punch-roster`

export type FindingLink = { href: string; label: string; hint: string; kind: "employee" | "search" }
export type FindingView = {
  heading: string
  subheading?: string
  facts: { label: string; value: string }[]
  cause: string
  steps: string[]
  links: FindingLink[]
}

const who = (employee: Pick<RosterEmployee, "employeeNo" | "name">) => `${employee.employeeNo} ${employee.name}`
const open = (employee: RosterEmployee): FindingLink =>
  ({ href: employeeLink(employee), label: "開啟員工資料", hint: who(employee), kind: "employee" })
const search = (name: string): FindingLink =>
  ({ href: searchLink(name), label: `搜尋「${name}」`, hint: "在員工資料維護", kind: "search" })

/** One name when every device has it, otherwise each device's. */
function namesText(names: ListedName[], device: (id: number) => string) {
  const shown = names.map((item) => item.name?.trim() || "未填姓名")
  if (new Set(shown).size === 1) return names.length > 1 ? `${shown[0]}（${names.length} 台相同）` : shown[0]
  return names.map((item, index) => `${device(item.device)}：${shown[index]}`).join("、")
}

const firstName = (names: ListedName[]) => names.map((item) => item.name?.trim()).find((name): name is string => Boolean(name))
const lastPunch = (value: string | null) => value ? `最近打卡 ${rosterDate(value)}` : "沒有打卡紀錄"

function accountsText(accounts: Candidate["accounts"]) {
  if (!accounts.length) return "尚無打卡帳號"
  return `目前帳號 ${accounts.map((item) => `${item.account}（${lastPunch(item.lastPunchAt)}）`).join("、")}`
}

export function describeFinding(finding: Finding, context: { devices: PunchDevice[]; suggestedAccount: string | null }): FindingView {
  const device = (id: number) => context.devices.find((item) => item.id === id)?.name ?? `卡機 ${id}`
  const deviceList = (ids: number[]) => ids.map(device).join("、")
  const employee = "employee" in finding ? finding.employee : undefined
  const person = employee && { heading: who(employee), subheading: employee.unit ?? undefined }

  switch (finding.check) {
    case "device_offline":
      return {
        heading: device(finding.device),
        facts: [{ label: "最後回報", value: finding.lastSeenAt ? rosterTime(finding.lastSeenAt) : "從未連線" }],
        cause: "卡機斷電、網路中斷、IP 位址變更，或收集程式沒有執行。",
        steps: ["確認卡機電源與網路連線。", "確認收集程式仍在執行；連線恢復後約 5 分鐘內不再列出。"],
        links: [],
      }
    case "roster_stale":
      return {
        heading: device(finding.device),
        facts: [{ label: "名單同步", value: finding.usersSyncedAt ? rosterTime(finding.usersSyncedAt) : "尚未同步" }],
        cause: "每天 03:30 對帳時這台卡機沒有連線，或收集程式沒有執行。",
        steps: ["確認卡機與收集程式連線正常。", "下一次每日對帳完成後不再列出。"],
        links: [],
      }
    case "clock_drift":
      return {
        heading: device(finding.device),
        facts: [{ label: "時鐘誤差", value: `卡機${clockText(finding.offset)}` }],
        cause: "卡機時鐘漂移，或停電後時間重設。",
        steps: ["在卡機選單手動校正日期與時間。", "約 5 分鐘後的下一次回報會更新誤差。"],
        links: [],
      }
    case "records_pending":
      return {
        heading: device(finding.device),
        facts: [{ label: "卡機筆數", value: `${finding.recordCount} 筆` }, { label: "已保存", value: `${finding.savedCount} 筆` }],
        cause: "收集程式還沒下載新的紀錄，或上傳失敗。",
        steps: ["通常下一輪（約 5 分鐘）就會補齊。", "超過一小時仍未補齊，請檢查收集程式的執行紀錄。"],
        links: [],
      }
    case "unmapped": {
      const name = firstName(finding.names)
      const facts = [
        { label: "卡機姓名", value: namesText(finding.names, device) },
        { label: "未對照", value: deviceList(finding.devices) },
        { label: "打卡", value: finding.punches
          ? `${finding.punches.total} 筆，${lastPunch(finding.punches.lastAt)}` : "沒有打卡紀錄" },
      ]
      const base = { heading: `帳號 ${finding.account}`, facts }
      if (finding.kind === "partial") {
        const holders = finding.holders.map(who).join("、")
        return {
          ...base, facts: [...facts, { label: "已對照", value: holders }],
          cause: `這個帳號在其他卡機已對照到 ${holders}，但列出的卡機沒有對照，那裡的打卡不會算進出勤。`,
          steps: ["開啟員工資料，確認打卡帳號後儲存，系統會在所有啟用中的卡機設定同一帳號。"],
          links: finding.holders.map(open),
        }
      }
      if (finding.kind === "same_name") {
        const candidates = finding.candidates
        const facts2 = [...facts, ...candidates.map((item) =>
          ({ label: "同名員工", value: `${who(item.employee)}，${accountsText(item.accounts)}` }))]
        const links = candidates.map((item) => open(item.employee))
        if (candidates.length > 1) {
          return { ...base, facts: facts2, links, cause: "卡機上的姓名有多位同名員工。",
            steps: [`確認是哪一位員工後，開啟其員工資料，把打卡帳號設為 ${finding.account} 後儲存。`] }
        }
        const [{ employee: match, accounts }] = candidates
        if (!accounts.length) {
          return { ...base, facts: facts2, links, cause: "卡機上已建立帳號，但還沒在員工資料維護設定。",
            steps: [`開啟 ${who(match)} 的員工資料，把打卡帳號設為 ${finding.account} 後儲存。`] }
        }
        return {
          ...base, facts: facts2, links,
          cause: `${who(match)} 目前對到其他帳號：可能設錯帳號，或卡機上是另一位同名的人。`,
          steps: [
            `比較兩個帳號的最近打卡日，確認 ${who(match)} 實際使用哪一個。`,
            `若是這個帳號，開啟員工資料把打卡帳號改為 ${finding.account} 後儲存；原帳號之後會列在這裡，再依情況處理。`,
            "若是另一位同名的人，先替那位員工建檔再設定帳號。",
          ],
        }
      }
      if (finding.kind === "recent") {
        return {
          ...base, links: name ? [search(name)] : [],
          cause: "近 60 天有打卡，但找不到同名的員工：可能還沒建檔，或卡機上的姓名打錯。",
          steps: [
            `尚未建檔的員工：先在員工資料維護新增員工，再把打卡帳號設為 ${finding.account}。`,
            "卡機姓名打錯：在卡機更正姓名，隔天 03:30 對帳後會帶出同名員工。",
            "不是本院員工：在卡機刪除這個使用者。",
          ],
        }
      }
      return {
        ...base, links: name ? [search(name)] : [],
        cause: `${finding.punches ? "超過 60 天沒有打卡" : "沒有任何打卡紀錄"}，多半已離職或沒有使用。`,
        steps: [
          "已離職或不再使用：在每台卡機刪除這個使用者，約 5 分鐘後不再列出。",
          `在職員工：先在員工資料維護建檔，再把打卡帳號設為 ${finding.account}。`,
        ],
      }
    }
    case "unattributed": {
      const holders = finding.holders.map(who).join("、")
      return {
        heading: `帳號 ${finding.account}`,
        facts: [
          { label: "打卡卡機", value: deviceList(finding.devices) },
          { label: "近 60 天", value: `${finding.recent} 筆，最近 ${rosterDate(finding.lastAt)}` },
          ...holders ? [{ label: "已對照", value: `${holders}（其他卡機）` }] : [],
        ],
        cause: holders
          ? `這個帳號在其他卡機已對照到 ${holders}，但列出的卡機沒有對照，也不在名單上。`
          : "這個帳號已從卡機刪除，也沒有對照員工，這些打卡不會算進任何人的出勤。",
        steps: holders
          ? ["開啟員工資料，確認打卡帳號後儲存，這些打卡就會歸屬給該員工。"]
          : ["若這些是某位員工的打卡，到員工資料維護替他設定這個帳號，打卡會一併歸屬。",
            "不需要歸屬就不必處理，最後一筆超過 60 天後不再列出。"],
        links: finding.holders.map(open),
      }
    }
    case "no_account": {
      const candidates = finding.candidates
      return {
        ...person!,
        facts: [
          { label: "到職日", value: plainDate(finding.employee.hireDate) },
          ...candidates.map((item) => ({ label: "卡機同名帳號",
            value: `${item.account}（${lastPunch(item.lastPunchAt)}）` })),
        ],
        cause: candidates.length ? "卡機上已有同名的帳號，只差在員工資料維護設定。"
          : "卡機上還沒有這位員工的帳號，或這位員工實際不需要打卡。",
        steps: candidates.length === 1
          ? [`開啟員工資料，把打卡帳號設為 ${candidates[0].account} 後儲存。`]
          : candidates.length
            ? ["確認哪一個是這位員工的帳號，再開啟員工資料設定打卡帳號。"]
            : [
              `在每台卡機建立使用者${context.suggestedAccount ? `，帳號可用 ${context.suggestedAccount}` : ""}，姓名與員工相同。`,
              "回到員工資料維護設定打卡帳號。",
              "實際不需打卡：在員工資料改為「不需打卡」並填寫原因。",
            ],
        links: [open(finding.employee)],
      }
    }
    case "missing_on_device":
      return {
        ...person!,
        facts: [{ label: "打卡帳號", value: finding.account }, { label: "缺少的卡機", value: deviceList(finding.devices) }],
        cause: "這個帳號在列出的卡機被刪除，或當初只建在部分卡機。",
        steps: [
          `在缺少的卡機建立同一帳號 ${finding.account}，姓名與員工相同，約 5 分鐘後不再列出。`,
          "若打卡帳號設錯，開啟員工資料改正。",
        ],
        links: [open(finding.employee)],
      }
    case "split_accounts": {
      const accounts = context.devices.map((item) => {
        const held = finding.accounts.filter((entry) => entry.device === item.id).map((entry) => entry.account)
        return { label: item.name, value: held.length ? held.join("、") : "沒有帳號" }
      })
      return {
        ...person!, facts: accounts,
        cause: "各卡機的對照不一致，打卡可能只有部分算進出勤。",
        steps: [
          "開啟員工資料，確認正確的打卡帳號後儲存，系統會讓所有啟用中的卡機使用同一帳號。",
          "再確認每台卡機上都有這個帳號。",
        ],
        links: [open(finding.employee)],
      }
    }
    case "names_differ":
      return {
        heading: `帳號 ${finding.account}`,
        facts: [
          ...finding.names.map((item) => ({ label: device(item.device), value: item.name?.trim() || "未填姓名" })),
          { label: "對照員工", value: finding.employees.map(who).join("、") || "沒有對照" },
        ],
        cause: "建立帳號時各卡機輸入的姓名不同。",
        steps: ["在姓名有誤的卡機更正姓名，隔天 03:30 對帳後不再列出。"],
        links: finding.employees.map(open),
      }
    case "name_mismatch": {
      const facts = [
        { label: "打卡帳號", value: finding.account },
        { label: "卡機姓名", value: namesText(finding.names, device) },
      ]
      if (finding.kind === "blank") {
        return { ...person!, facts, cause: "卡機上沒有登錄姓名，無法核對是不是同一人。",
          steps: ["在卡機補上員工姓名，隔天 03:30 對帳後不再列出。"], links: [open(finding.employee)] }
      }
      if (finding.kind === "unreadable") {
        return { ...person!, facts, cause: "卡機上的姓名無法顯示，無法核對是不是同一人。",
          steps: ["在卡機重新輸入姓名；卡機無法顯示的字可改用同音字，隔天 03:30 對帳後更新。"],
          links: [open(finding.employee)] }
      }
      const owners = finding.owners.map(who).join("、")
      return {
        ...person!,
        facts: [...facts, { label: "打卡", value: lastPunch(finding.lastPunchAt) },
          ...owners ? [{ label: "同名員工", value: owners }] : []],
        cause: owners ? `卡機姓名和 ${owners} 相同，打卡帳號可能接錯人。`
          : "可能是打卡帳號接錯人、員工改名，或卡機上的姓名打錯。",
        steps: [
          "確認這個帳號實際是誰在使用。",
          "帳號接錯人：開啟員工資料改正打卡帳號。",
          "員工改名或卡機打錯：在卡機更正姓名，隔天 03:30 對帳後不再列出。",
        ],
        links: [open(finding.employee), ...finding.owners.map(open)],
      }
    }
    case "before_hire":
      return {
        ...person!,
        facts: [
          { label: "打卡帳號", value: finding.account },
          { label: "到職日", value: plainDate(finding.employee.hireDate) },
          { label: "到職前", value: `${finding.before} 筆（${rosterDate(finding.firstAt)}–${rosterDate(finding.lastBeforeAt)}）` },
          { label: "到職後", value: `${finding.since} 筆` },
        ],
        cause: finding.since ? "可能是回任員工沿用原帳號；不是的話，帳號或到職日可能有誤。"
          : "到職後沒有打卡，帳號可能設成別人的帳號，或到職日填錯。",
        steps: finding.since
          ? ["回任員工沿用原帳號可以不處理，到職滿 90 天後不再列出。", "不是回任：確認打卡帳號與到職日，有誤就在員工資料更正。"]
          : ["確認這個帳號是不是這位員工的；不是就開啟員工資料改正打卡帳號。", "到職日有誤：在員工資料更正。"],
        links: [open(finding.employee)],
      }
    case "resigned_listed":
      return {
        ...person!,
        facts: [
          { label: "打卡帳號", value: finding.account },
          { label: "離職日", value: plainDate(finding.employee.resignDate) },
          { label: "所在卡機", value: deviceList(finding.devices) },
        ],
        cause: "員工已離職，卡機上的使用者還沒刪除。",
        steps: [
          "在列出的卡機刪除這個使用者，約 5 分鐘後不再列出。",
          "員工資料的打卡帳號要保留，歷史打卡才能歸屬；這個帳號也不要再發給別人。",
        ],
        links: [open(finding.employee)],
      }
    case "after_resign":
      return {
        ...person!,
        facts: [
          { label: "打卡帳號", value: finding.account },
          { label: "離職日", value: plainDate(finding.employee.resignDate) },
          { label: "離職後", value: `${finding.count} 筆，最近 ${rosterDate(finding.lastAt)}` },
        ],
        cause: "離職日可能填錯，或有其他人使用這個帳號。",
        steps: [
          "確認離職日正確，有誤就在員工資料更正。",
          "別人使用：在卡機刪除這個使用者；最後一筆超過 60 天後不再列出。",
        ],
        links: [open(finding.employee)],
      }
  }
}
