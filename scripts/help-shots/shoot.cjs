// Takes the pictures of 使用說明 from the local site and records where each numbered marker goes; see README.md.
// node scripts/help-shots/shoot.cjs rosters|requests [section …]
const fs = require("node:fs")
const path = require("node:path")
const root = path.join(__dirname, "../..")
const { chromium } = require(path.join(root, ".local/verification/browser-tools/node_modules/playwright"))
const sharp = require(path.join(root, "web/node_modules/sharp"))

const site = "http://127.0.0.1:3210"
const folder = path.join(root, "web/public/help")
const list = path.join(root, "web/lib/help-shots.json")
const next = new Date(Date.now() + 8 * 3600e3)
next.setUTCMonth(next.getUTCMonth() + 1, 1)
const month = next.toISOString().slice(0, 7)
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
const shots = {}

/** A page signed in as one of the made-up people of seed.py, or nobody. */
async function open(browser, who, address, { width = 1280, height = 1000, phone = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: phone ? 2 : 1.5, locale: "zh-TW",
    timezoneId: "Asia/Taipei", reducedMotion: "reduce", isMobile: phone, hasTouch: phone })
  if (who) await context.addCookies([{ name: "hr_line_test_session", value: `help${who}`.padEnd(43, "x"), url: site }])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(site + address, { waitUntil: "load", timeout: 60000 })
  await settled(page)
  return page
}

/** Waits for the page to answer to clicks and for its waiting screen to go. */
async function settled(page) {
  await page.addStyleTag({ content: "nextjs-portal, .demo-help { display: none !important }" }).catch(() => {})
  await page.waitForTimeout(700)
  await page.evaluate(() => document.fonts.ready)
}

const union = (boxes) => {
  const x = Math.min(...boxes.map((box) => box.x)), y = Math.min(...boxes.map((box) => box.y))
  return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) - x, height: Math.max(...boxes.map((box) => box.y + box.height)) - y }
}

/** Pictures the parts given, with a margin, and keeps where each mark is in percent of the picture. A mark may be several parts. `open` keeps
 * the list open that closes when the focus leaves it. */
async function shoot(page, name, parts, marks, { margin = 6, height, open = false } = {}) {
  await page.mouse.move(0, 0)
  if (!open) await page.evaluate(() => document.activeElement?.blur?.())
  if (!await page.locator("[role=dialog][data-open], [role=alertdialog][data-open]").count()) await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(250)
  const box = async (part) => {
    const found = await part.first().boundingBox()
    if (!found) throw new Error(`${name}: nothing to picture for ${part}`)
    return found
  }
  const area = union(await Promise.all([parts].flat().map(box)))
  const size = page.viewportSize()
  const x = Math.max(0, area.x - margin), y = Math.max(0, area.y - margin)
  const clip = { x, y, width: Math.min(size.width, area.x + area.width + margin) - x, height: height ?? area.height + area.y - y + margin }
  const fixed = await page.locator("[role=dialog][data-open], [role=alertdialog][data-open]").count() > 0
  if (fixed) clip.height = Math.min(clip.height, size.height - y)
  const places = []
  for (const mark of marks) {
    const at = union(await Promise.all([mark].flat().map(box)))
    places.push([(at.x - x) / clip.width, (at.y - y) / clip.height, at.width / clip.width, at.height / clip.height]
      .map((part) => Math.round(part * 10000) / 100))
  }
  const image = sharp(await page.screenshot({ clip, fullPage: !fixed }))
  const saved = await image.webp({ quality: 82, effort: 6 }).toFile(path.join(folder, `${name}.webp`))
  shots[name] = { width: saved.width, height: saved.height, marks: places }
  console.log(name, `${saved.width}x${saved.height}`, `${Math.round(saved.size / 1024)} KB`)
}

const button = (scope, name, exact = false) => scope.getByRole("button", { name, exact })
const dialog = (page) => page.locator("[role=dialog][data-open], [role=alertdialog][data-open]").last()
const card = (page, title) => page.locator("main a", { hasText: title }).first()

const day = (page, number) => page.locator(`[data-slot=calendar-day][data-value="${month}-${String(number).padStart(2, "0")}"]`)
const choose = (scope, text) => scope.getByText(text, { exact: true }).click()
/** The month's days that nobody works: weekends and those the calendar marks. */
const restDays = (page) => page.locator("[data-slot=calendar-day][data-weekend=true], [data-slot=calendar-day][data-holiday=true]")

async function startBatch(page) {
  await button(page, "批次新增").click()
  await button(dialog(page), "開始選日期").click()
  await button(page, "選取週間").waitFor()
  await settled(page)
}

const sections = {
  async login(browser) {
    const entry = await open(browser, null, "/")
    const start = entry.locator(".entry-actions .button.primary")
    await start.evaluate((link) => { for (const node of link.childNodes) if (node.nodeType === 3 && node.data.includes("模擬")) node.data = " 使用 LINE 驗證 " })
    await shoot(entry, "login-entry", [entry.locator(".masthead"), entry.locator("main")], [start], { margin: 0 })

    const phone = await open(browser, null, "/liff?returnTo=%2F&start=line", { width: 390, height: 900, phone: true })
    const number = phone.locator("#binding-document")
    await number.waitFor()
    await phone.locator("#binding-format").evaluate((hint) => { hint.textContent = "請輸入員工主檔登記的證件號碼。" })
    await number.evaluate((field) => field.removeAttribute("pattern"))
    await number.fill("A123456789")
    await phone.locator("#binding-birthdate").fill("1990-01-01")
    const send = phone.locator(".flow-form button[type=submit]")
    await shoot(phone, "login-match", phone.locator(".auth-card"), [number, phone.locator("#binding-birthdate"), send], { margin: 8 })
    // The local sign-in only takes made-up numbers; the picture shows the one everyone uses as an example.
    await number.fill("Z023456789")
    await send.click()
    await phone.locator(".binding-details").waitFor()
    await shoot(phone, "login-bind", phone.locator(".auth-card"), [phone.locator(".binding-details"), button(phone, "確認並綁定")], { margin: 8 })

    const home = await open(browser, "clerk", "/")
    await shoot(home, "login-home", [home.locator(".masthead"), home.locator("main section").first()],
      [home.locator("main section .feature-grid").first(), home.locator(".header-actions")], { margin: 0 })
    for (const [name, title] of [["profile-open", "個人資料"], ["roster-open", "班表編輯"]])
      await shoot(home, name, home.locator("section[aria-labelledby=personal-title]"), [card(home, title)])
  },

  async profile(browser) {
    const page = await open(browser, "clerk", "/profile", { height: 1250 })
    const edits = page.getByRole("button", { name: /^修改/ })
    await shoot(page, "profile-page", page.locator("main > div").first(),
      [edits.nth(0), edits.nth(1), edits.nth(2), page.getByText("基本資料與任職資料如需更正")])
    await edits.nth(0).click()
    const form = dialog(page)
    await form.locator("[data-field=mobilePhone] input").fill("0911111111")
    await form.locator("textarea").fill("換了新手機")
    await form.locator("[data-field=mobilePhone] input").focus()
    await shoot(page, "profile-edit", form, [form.locator("[data-field=mobilePhone]"), button(form, "送出申請")], { margin: 24 })
    await button(form, "送出申請").click()
    await form.getByText("已送出申請").waitFor()
    await button(form, "完成").click()
    await page.getByText("聯絡方式修改申請").waitFor()
    await settled(page)
    const strip = page.locator("[data-status=submitted]").first()
    await shoot(page, "profile-sent", page.locator("section, article").filter({ has: strip }).last(),
      [strip.locator("p").first().locator(".."), button(strip, /查看/), button(strip, /取回/)])
  },

  async "roster-office"(browser) {
    const page = await open(browser, "clerk", `/roster?month=${month}`, { height: 1300 })
    const controls = page.locator("[class*=roster-draft][class*=controls]").first()
    const calendar = page.getByRole("region", { name: "選擇排班日期" })
    const period = page.getByRole("group", { name: "班表期間" })
    await shoot(page, "office-month", [controls, period, day(page, 9)], [period, button(page, "批次新增")])

    await startBatch(page)
    await button(page, "選取週間").click()
    // The first of January is a weekday and a holiday.
    for (const holiday of await page.locator("[data-slot=calendar-day][data-weekend=false][data-holiday=true]").all()) await holiday.click()
    await settled(page)
    await shoot(page, "office-dates", calendar, [button(page, "選取週間"), day(page, 13), button(page, /設定班次/)])
    await button(page, /設定班次/).click()
    await choose(dialog(page), "預排班")
    await dialog(page).getByRole("radio", { name: /^A 08|^A\s*08/ }).or(dialog(page).locator("label", { hasText: "08:00–12:00" })).first().click()
    await settled(page)
    await shoot(page, "office-shift", dialog(page), [dialog(page).locator("label[data-kind=work]"), dialog(page).locator("label", { hasText: "08:00–12:00" }),
      button(dialog(page), "儲存班次")], { margin: 24 })
    await button(dialog(page), "儲存班次").click()
    await page.getByText(/已儲存 \d+ 日班次/).waitFor()

    await startBatch(page)
    for (const free of await restDays(page).all()) await free.click()
    await button(page, /設定班次/).click()
    await choose(dialog(page), "預排假")
    await choose(dialog(page), "一般休假")
    await settled(page)
    await shoot(page, "office-off", dialog(page), [dialog(page).locator("label[data-kind=off]"), dialog(page).locator("label", { hasText: "一般休假" }),
      button(dialog(page), "儲存班次")], { margin: 24 })
    await button(dialog(page), "儲存班次").click()
    await page.getByText(/已儲存 \d+ 日班次/).waitFor()

    await settled(page)
    await day(page, 20).click()
    await dialog(page).waitFor()
    await settled(page)
    await shoot(page, "office-day", dialog(page), [dialog(page).locator("strong", { hasText: "目前班次" }).locator("xpath=../.."), dialog(page).locator("section", { hasText: "24 小時制" }).last().locator("[class*=panelTitle]"),
      button(dialog(page), "儲存班次")], { margin: 24 })
    await button(dialog(page), "取消").click()

    await settled(page)
    const panel = page.getByRole("region", { name: /的班表送出進度/ })
    await shoot(page, "office-send", panel, [panel.locator("[role=progressbar]"), panel.locator("ol"), button(panel, "送出班表")])
    await button(panel, "送出班表").click()
    await button(dialog(page), "確認送出班表").click()
    await panel.getByText("已送出").first().waitFor()
    await settled(page)
    await shoot(page, "office-progress", panel, [panel.locator("[role=status]"), panel.locator("ol"), button(panel, /取回/)])
  },

  async "roster-nursing"(browser) {
    const page = await open(browser, "nurse", `/roster?month=${month}`)
    const calendar = page.getByRole("region", { name: "選擇排班日期" })
    const period = page.getByRole("group", { name: "班表期間" })
    await shoot(page, "nursing-month", calendar, [period, day(page, 14)])
    await day(page, 14).click()
    await choose(dialog(page), "預排假")
    await choose(dialog(page), "預約休")
    await settled(page)
    await shoot(page, "nursing-off", dialog(page), [dialog(page).locator("label[data-kind=off]"), dialog(page).locator("label", { hasText: "預約休" }),
      [dialog(page).locator("label", { hasText: "特休假" }), dialog(page).locator("label", { hasText: "補休假" })], button(dialog(page), "儲存班次")], { margin: 24 })
    await button(dialog(page), "儲存班次").click()
    await page.getByText(/已儲存 \d+ 日班次/).waitFor()
    for (const [number, kind] of [[15, "預約休"], [28, "特休假"]]) {
      await settled(page)
      await day(page, number).click()
      await choose(dialog(page), "預排假")
      await choose(dialog(page), kind)
      await button(dialog(page), "儲存班次").click()
      await page.getByText(/已儲存 \d+ 日班次/).waitFor()
    }
    await settled(page)
    const panel = page.getByRole("region", { name: /的班表送出進度/ })
    await shoot(page, "nursing-send", panel, [panel.locator("[role=progressbar]"), button(panel, "送出班表")])
    await button(panel, "送出班表").click()
    await button(dialog(page), "確認送出班表").click()
    await panel.getByText("已送出").first().waitFor()
    await settled(page)
    await shoot(page, "nursing-progress", panel, [panel.locator("[role=status]"), button(panel, /取回/)])

    const now = await open(browser, "nurse", `/roster?month=${today.slice(0, 7)}&date=${today.slice(0, 7)}-16&view=week`)
    await shoot(now, "nursing-result", now.getByRole("region", { name: "選擇排班日期" }), [now.getByRole("group", { name: "班表期間" }),
      now.getByText("班別時間").first().locator(".."), now.locator("tr", { hasText: "李小華" }).first()])
  },

  async "roster-manager"(browser) {
    const front = await open(browser, "head", `/roster?month=${month}`, { width: 1280 })
    await shoot(front, "manager-open", [front.locator("[class*=roster-draft][class*=controls]").first(), front.getByRole("region", { name: "選擇排班日期" })],
      [button(front, "全單位排班")])

    const page = await open(browser, "head", `/roster?month=${month}&sheet=1`, { width: 1440, height: 760 })
    const row = (name) => page.locator("tr[data-person]", { hasText: name })
    const cell = (name, number) => row(name).locator(`[data-cell="${month}-${String(number).padStart(2, "0")}"]`)
    const tray = page.locator("[class*=unit-sheet][class*=tray]").first()
    const pick = (name) => page.locator("button[data-card]", { hasText: name }).first()
    const board = page.locator("[class*=unit-sheet][class*=board]").first()
    const statusCards = page.locator("[class*=sheet-status][class*=cards] > *")
    const foot = page.locator("tfoot")
    const whole = [page.locator("header", { hasText: "全單位排班" }).last(), foot]
    await foot.waitFor()
    await settled(page)
    await shoot(page, "manager-sheet", whole, [statusCards.first(), row("吳家明").locator("th"), tray.locator("[role=group]").first(),
      [page.locator("thead th").filter({ hasText: "休假" }).last(), row("蔡小晴").locator("td").last()], foot], { margin: 0 })

    await pick("08–16").click()
    for (const number of [4, 5, 6, 7, 8]) await cell("李小華", number).click()
    await settled(page)
    await shoot(page, "manager-place", whole, [pick("08–16"), [cell("李小華", 4), cell("李小華", 8)], button(page, "復原", true)], { margin: 0 })
    await page.keyboard.press("Escape")
    await page.setViewportSize({ width: 1440, height: 1000 })
    await cell("李小華", 6).click()
    await dialog(page).getByText("清為未排").waitFor()
    await settled(page)
    const times = dialog(page)
    await shoot(page, "manager-cell", times, [times.locator("section", { hasText: "24 小時制" }).last(), times.locator("[class*=noteTitle]"), button(times, "清為未排"), button(times, "套用", true)], { margin: 24 })
    await button(times, "取消").click()

    await page.setViewportSize({ width: 1440, height: 1700 })
    await button(page, "自動排班").click()
    const auto = dialog(page)
    await auto.getByText("各時段需要人數").waitFor()
    for (const [place, needs] of [[0, [3, 3, 3, 3, 3, 2, 2, 2]], [1, [2, 2, 2, 2, 2, 2, 2, 2]], [2, [1, 1, 1, 1, 1, 1, 1, 1]]]) {
      const fields = auto.locator("tbody").first().locator("tr").nth(place).locator("input:not([type=hidden])")
      for (const [index, need] of needs.entries()) await fields.nth(index).fill(String(need))
    }
    await settled(page)
    const block = (title) => auto.locator("section", { hasText: title }).last()
    await shoot(page, "manager-auto-unit", auto, [block("各時段需要人數"), block("班表規則"), auto.locator("tr", { hasText: "王小美" }).first(), button(auto, "儲存設定")], { margin: 24 })
    await button(auto, "儲存設定").click()
    await auto.getByText("單位設定已儲存").waitFor()
    await settled(page)
    await shoot(page, "manager-auto-month", auto, [auto.locator("dl"), auto.locator("tbody tr").first().locator("[class*=stepperGroup]"), button(auto, "開始排班")], { margin: 24 })
    await button(auto, "開始排班").click()
    await page.getByText(/已自動排入/).first().waitFor({ timeout: 30000 })
    await page.setViewportSize({ width: 1440, height: 760 })
    await settled(page)
    await shoot(page, "manager-auto-done", whole, [statusCards.filter({ hasText: "已自動排入" }), foot, button(page, /^儲存/)], { margin: 0 })

    // Taking away a night shift leaves the ward short, which the sheet tells at once.
    const night = page.locator("tr[data-person] [data-cell]", { hasText: /^N$/ }).first()
    const at = await night.getAttribute("data-cell")
    await pick("一般休假").click()
    await night.click()
    await page.keyboard.press("Escape")
    await settled(page)
    const short = statusCards.filter({ hasText: "人力不足" })
    await shoot(page, "manager-remind", whole, [short, foot.locator("tr").last().locator("td").nth(Number(at.slice(8)) - 1)], { margin: 0 })
    await button(page, "復原", true).click()

    await button(page, /^儲存/).click()
    await page.getByText(/已儲存/).first().waitFor()
    await page.setViewportSize({ width: 1440, height: 1100 })
    await button(page, "送出簽核").click()
    const send = dialog(page)
    await send.getByText("簽核流程").waitFor()
    await settled(page)
    await shoot(page, "manager-send", send, [send.locator("section", { hasText: "簽核流程" }).last(), button(send, "確認送出")], { margin: 24 })
    await button(send, "確認送出").click()
    await statusCards.filter({ hasText: "簽核中" }).first().waitFor()

    const chief = await open(browser, "chief", "/approvals")
    await chief.locator("main a", { hasText: "示範病房" }).first().click()
    await button(chief, "退回", true).first().click()
    await dialog(chief).locator("textarea").fill("1/18 小夜請再增加 1 人")
    await dialog(chief).getByRole("button", { name: /確認退回|退回/ }).last().click()
    await chief.waitForTimeout(1500)

    const again = await open(browser, "head", `/roster?month=${month}&sheet=1`, { width: 1440, height: 760 })
    await again.locator("tfoot").waitFor()
    await settled(again)
    await shoot(again, "manager-returned", [again.locator("header", { hasText: "全單位排班" }).last(), again.locator("tfoot")],
      [again.locator("[class*=sheet-status][class*=cards] > *").first(), button(again, "匯出 Excel"), button(again, "送出簽核")], { margin: 0 })
  },
}

Object.assign(sections, require("./requests.cjs")({ open, settled, shoot, button, dialog, month, today, site }))

/** Those of seed.py, then those of `make requests`. A group goes on from what the one before it sent. */
const groups = {
  rosters: [["login"], ["profile"], ["roster-office"], ["roster-nursing", "roster-manager"]],
  requests: [["attendance", "corrections", "overtime"], ["approvals", "swap", "leave"], ["line", "calendar", "org-chart"], ["unit-attendance", "monthly-report"]],
}

async function run() {
  fs.mkdirSync(folder, { recursive: true })
  const [half, ...names] = process.argv.slice(2)
  if (!groups[half]) throw new Error("用法：shoot.cjs rosters|requests [section …]")
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  let failed = false
  try {
    await Promise.all(groups[half].map(async (group) => {
      for (const name of group) if (!names.length || names.includes(name)) {
        await sections[name](browser).catch((error) => { failed = true; console.error(name, error.message.split("\n").slice(0, 6).join("\n")) })
      }
    }))
  } finally {
    await browser.close()
    const before = fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : {}
    const all = { ...before, ...shots }
    const lines = Object.keys(all).sort().map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(all[name])}`)
    fs.writeFileSync(list, `{\n${lines.join(",\n")}\n}\n`)
  }
  if (failed) process.exit(1)
}

module.exports = { open, settled, shoot, button, dialog, card, sections, month }
if (require.main === module) run()
