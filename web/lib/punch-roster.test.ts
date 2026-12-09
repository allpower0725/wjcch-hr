import assert from "node:assert/strict"
import test from "node:test"

import { clockText, describeFinding, elapsed, employeeLink, groupFindings, levelCounts, punchRosterChecks, rosterDate,
  rosterTime, searchLink, type Finding, type PunchDevice, type RosterEmployee } from "./punch-roster"

const devices: PunchDevice[] = [
  { id: 1, name: "GT100 A", lastSeenAt: "2026-12-09T12:40:00Z", usersSyncedAt: "2026-12-08T19:31:00Z", recordCount: 10,
    savedCount: 10, userCount: 91, listedCount: 91, clockOffset: -1 },
  { id: 16, name: "GT100 B", lastSeenAt: "2026-12-09T12:40:00Z", usersSyncedAt: "2026-12-08T19:31:00Z", recordCount: 8,
    savedCount: 8, userCount: 91, listedCount: 91, clockOffset: 2 },
]
const context = { devices, suggestedAccount: "9265" }

function person(changes: Partial<RosterEmployee> = {}): RosterEmployee {
  return { employeeId: 272, employeeNo: "P272", name: "曾垂娟", unit: "護理部", employment: "active", hireDate: "2026-11-20",
    resignDate: null, ...changes }
}

const unmapped = (changes: Partial<Extract<Finding, { check: "unmapped" }>>): Finding => ({
  check: "unmapped", level: "action", kind: "idle", account: "9262", devices: [1, 16],
  names: [{ device: 1, name: "曾垂娟" }, { device: 16, name: "曾垂娟" }], punches: null, holders: [], candidates: [], ...changes,
})

test("checks are grouped in the page's order, with clear checks apart", () => {
  const findings: Finding[] = [
    unmapped({}),
    { check: "device_offline", level: "action", device: 16, lastSeenAt: null },
    { check: "records_pending", level: "notice", device: 1, recordCount: 11, savedCount: 10 },
  ]
  const { found, clear } = groupFindings(findings)
  assert.deepEqual(found.map((group) => [group.code, group.actions, group.notices]),
    [["device_offline", 1, 0], ["records_pending", 0, 1], ["unmapped", 1, 0]])
  assert.equal(found.length + clear.length, punchRosterChecks.length)
  assert.equal(clear[0].code, "roster_stale")
  assert.deepEqual(levelCounts(findings), { action: 2, notice: 1 })
})

test("an unmapped account in a free employee's name points at that employee", () => {
  const view = describeFinding(unmapped({ kind: "same_name", candidates: [{ employee: person(), accounts: [] }],
    punches: { total: 14, firstAt: "2026-11-20T00:01:00Z", lastAt: "2026-12-09T00:05:00Z" } }), context)
  assert.equal(view.heading, "帳號 9262")
  assert.deepEqual(view.facts, [
    { label: "卡機姓名", value: "曾垂娟（2 台相同）" },
    { label: "未對照", value: "GT100 A、GT100 B" },
    { label: "打卡", value: "14 筆，最近打卡 2026/12/09" },
    { label: "同名員工", value: "P272 曾垂娟，尚無打卡帳號" },
  ])
  assert.deepEqual(view.steps, ["開啟 P272 曾垂娟 的員工資料，把打卡帳號設為 9262 後儲存。"])
  assert.deepEqual(view.links, [{ href: "/employees?employee=272&from=punch-roster", label: "開啟員工資料",
    hint: "P272 曾垂娟", kind: "employee" }])
})

test("an employee who holds another account is asked which one is right", () => {
  const holder = person({ employeeId: 274, employeeNo: "P274", name: "郭芷茵" })
  const view = describeFinding(unmapped({ account: "9264", kind: "same_name", names: [{ device: 1, name: "郭芷茵" }],
    devices: [1], candidates: [{ employee: holder, accounts: [{ account: "9239", lastPunchAt: "2026-08-21T01:00:00Z" }] }] }),
  context)
  assert.equal(view.facts.at(-1)?.value, "P274 郭芷茵，目前帳號 9239（最近打卡 2026/08/21）")
  assert.match(view.cause, /P274 郭芷茵 目前對到其他帳號/)
  assert.match(view.steps[1], /改為 9264/)
})

test("accounts without an employee offer a name search or deletion on the devices", () => {
  const recent = describeFinding(unmapped({ account: "9190", kind: "recent", names: [{ device: 1, name: "馮 迪士" }],
    punches: { total: 24, firstAt: "2026-11-01T00:00:00Z", lastAt: "2026-11-29T00:00:00Z" } }), context)
  assert.deepEqual(recent.links, [{ href: "/employees?q=%E9%A6%AE%20%E8%BF%AA%E5%A3%AB&from=punch-roster",
    label: "搜尋「馮 迪士」", hint: "在員工資料維護", kind: "search" }])
  assert.match(recent.steps[0], /打卡帳號設為 9190/)

  const idle = describeFinding(unmapped({ account: "8010", names: [{ device: 1, name: null }, { device: 16, name: "許立菁" }] }),
    context)
  assert.equal(idle.facts[0].value, "GT100 A：未填姓名、GT100 B：許立菁")
  assert.equal(idle.cause, "沒有任何打卡紀錄，多半已離職或沒有使用。")
  assert.match(idle.steps[0], /刪除這個使用者/)
  assert.equal(idle.links[0].label, "搜尋「許立菁」")
})

test("an account kept by one device's mapping sends the holder to be saved again", () => {
  const view = describeFinding(unmapped({ kind: "partial", devices: [16], holders: [person()] }), context)
  assert.equal(view.facts.at(-1)?.value, "P272 曾垂娟")
  assert.match(view.steps[0], /所有啟用中的卡機設定同一帳號/)
})

test("an employee without an account gets a listed account or the next free number", () => {
  const listed = describeFinding({ check: "no_account", level: "action", employee: person(),
    candidates: [{ account: "9262", name: "曾垂娟", lastPunchAt: "2026-12-09T00:05:00Z" }] }, context)
  assert.equal(listed.heading, "P272 曾垂娟")
  assert.equal(listed.subheading, "護理部")
  assert.deepEqual(listed.facts, [{ label: "到職日", value: "2026/11/20" },
    { label: "卡機同名帳號", value: "9262（最近打卡 2026/12/09）" }])
  assert.deepEqual(listed.steps, ["開啟員工資料，把打卡帳號設為 9262 後儲存。"])

  const none = describeFinding({ check: "no_account", level: "action", employee: person({ hireDate: null }), candidates: [] },
    context)
  assert.equal(none.facts[0].value, "未填")
  assert.match(none.steps[0], /帳號可用 9265/)
  assert.match(none.steps[2], /不需打卡/)
  const noSuggestion = describeFinding({ check: "no_account", level: "action", employee: person(), candidates: [] },
    { devices, suggestedAccount: null })
  assert.equal(noSuggestion.steps[0], "在每台卡機建立使用者，姓名與員工相同。")
})

test("names, devices and dates explain the remaining checks", () => {
  const split = describeFinding({ check: "split_accounts", level: "action", employee: person(),
    accounts: [{ device: 1, account: "9001" }] }, context)
  assert.deepEqual(split.facts, [{ label: "GT100 A", value: "9001" }, { label: "GT100 B", value: "沒有帳號" }])

  const owner = person({ employeeId: 9, employeeNo: "P009", name: "楊淑貞" })
  const wrong = describeFinding({ check: "name_mismatch", level: "action", kind: "different",
    employee: person({ employeeNo: "P274", name: "郭芷茵" }), account: "9239", names: [{ device: 1, name: "楊淑貞" }],
    lastPunchAt: null, owners: [owner] }, context)
  assert.match(wrong.cause, /P009 楊淑貞 相同/)
  assert.deepEqual(wrong.links.map((link) => link.hint), ["P274 郭芷茵", "P009 楊淑貞"])

  const hired = describeFinding({ check: "before_hire", level: "action", employee: person({ hireDate: "2026-10-27" }),
    account: "9239", before: 117, firstAt: "2026-05-31T23:50:00Z", lastBeforeAt: "2026-08-21T09:00:00Z", since: 0 }, context)
  assert.equal(hired.facts[2].value, "117 筆（2026/06/01–2026/08/21）")
  assert.match(hired.cause, /到職後沒有打卡/)

  const clock = describeFinding({ check: "clock_drift", level: "action", device: 16, offset: -75 }, context)
  assert.deepEqual([clock.heading, clock.facts[0].value], ["GT100 B", "卡機慢 75 秒"])
})

test("times read in Taipei", () => {
  assert.equal(rosterTime("2026-12-08T19:31:58.5+00:00"), "2026/12/09 03:31")
  assert.equal(rosterDate("2026-05-31T16:30:00Z"), "2026/06/01")
  assert.equal(elapsed("2026-12-09T12:38:00Z", "2026-12-09T12:40:30Z"), "2 分鐘前")
  assert.equal(elapsed("2026-12-08T19:31:00Z", "2026-12-09T12:40:00Z"), "17 小時前")
  assert.equal(elapsed("2026-12-01T12:40:00Z", "2026-12-09T12:40:00Z"), "8 天前")
  assert.equal(elapsed("2026-12-09T12:40:20Z", "2026-12-09T12:40:00Z"), "剛剛")
  assert.deepEqual([clockText(0), clockText(3), clockText(-61)], ["沒有誤差", "快 3 秒", "慢 61 秒"])
  assert.equal(employeeLink({ employeeId: 5 }), "/employees?employee=5&from=punch-roster")
  assert.equal(searchLink("A&B"), "/employees?q=A%26B&from=punch-roster")
})
