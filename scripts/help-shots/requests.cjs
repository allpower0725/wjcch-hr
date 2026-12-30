// The pictures of the guides about requests, lookups and managers, on the data of `database.sh make requests`; see README.md.
module.exports = ({ open, settled, shoot, button, dialog, month, today, site }) => {
  const panel = (page, id) => page.locator(`section[aria-labelledby=${id}]`)
  const day = (page, date) => page.locator(`[data-slot=calendar-day][data-value="${date}"]`)
  const item = (page, scope, text) => scope.locator("li").filter({ hasText: text }).filter({ has: page.locator("a, button") }).last()
  const row = (scope, label) => [scope.locator("dt", { hasText: label }).first(), scope.locator("dt", { hasText: label }).first().locator("xpath=following-sibling::dd[1]")]

  /** Lets a window show all it holds, where the screen would have it scroll. */
  async function unfold(page) {
    await page.addStyleTag({ content: `[role=dialog][data-open], [role=dialog][data-open] * { max-block-size: none !important }
      [role=dialog][data-open] :is(form, form > div, [role=region]) { overflow: visible !important }` })
    await settled(page)
  }
  async function pick(page, label, choice) {
    await dialog(page).getByRole("combobox", { name: label, exact: true }).click()
    await page.getByRole("option", { name: choice }).first().click()
    await settled(page)
  }
  /** What a manager says to the first request of this person. */
  async function answer(browser, who, type, person, decision, reason) {
    const page = await open(browser, who, `/approvals?type=${type}`)
    await page.locator("main a", { hasText: person }).first().click()
    await button(page, new RegExp(`^${decision}`)).first().click()
    await dialog(page).locator("textarea:not([aria-hidden])").fill(reason)
    await dialog(page).locator("button[type=submit]").click()
    await page.waitForTimeout(1500)
    await page.close()
  }

  return {
    async line(browser) {
      const page = await open(browser, "clerk", "/", { height: 900 })
      const green = page.locator(".line-trigger")
      await shoot(page, "line-open", [page.locator(".masthead"), page.locator("main section .feature-grid").first()], [green], { margin: 0 })
      await green.click()
      await settled(page)
      await shoot(page, "line-join", dialog(page), [dialog(page).locator("img").last(), dialog(page).getByText("用 LINE 開啟").last().locator("..")], { margin: 24 })

      // Drawn after web/lib/line-message.ts, as LINE itself cannot be pictured without a real account.
      const chat = await open(browser, null, "/help", { width: 390, height: 900, phone: true })
      const bubble = ({ band, ink, tone, status, title, who = "", rows, action }) => `<article style="border-radius:16px;overflow:hidden;background:#fff;box-shadow:0 1px 3px #0002">
        <header style="display:flex;align-items:center;justify-content:space-between;background:${band};color:${ink};padding:12px 20px;font-size:14px">
          <span>人資工作台</span><b data-status style="background:#fff;border-radius:20px;padding:4px 12px">${status}</b></header>
        <div style="padding:16px 20px 8px"><b style="font-size:19px">${title}</b>${who && `<p style="margin:4px 0 0;font-size:16px">${who}</p>`}
          <dl data-facts style="margin:16px 0 0;padding-top:16px;border-top:1px solid #dce7f2;display:grid;gap:8px;font-size:14px">${rows.map(([name, value]) =>
            `<div style="display:grid;grid-template-columns:2fr 5fr;gap:12px"><dt style="color:#526579">${name}</dt><dd style="margin:0">${value}</dd></div>`).join("")}</dl></div>
        <footer style="padding:8px 20px 20px"><p data-action style="margin:0;border-radius:8px;background:${tone};color:#fff;text-align:center;padding:10px;font-weight:700">${action}</p></footer></article>`
      await chat.evaluate((html) => { document.body.innerHTML = html }, `<div id="chat" style="width:390px;background:#8cabd8;color:#1f2d3d;font-family:inherit;line-height:1.5">
        <div style="display:flex;align-items:center;gap:10px;background:#7d9dcb;color:#fff;padding:14px 16px;font-weight:700">人資工作台<span style="margin-inline-start:auto;font-size:13px;border:1px solid #fff;border-radius:20px;padding:2px 12px">示意圖</span></div>
        <div style="display:grid;gap:16px;padding:20px 24px 28px">${[
          bubble({ band: "#ffeed8", ink: "#8a4b00", tone: "#ae6319", status: "待您確認", title: "請您調班", who: "劉小雨（示範病房）", rows: [["劉小雨", "1/13（三）"], ["李小華", "1/11（一）"]], action: "開啟這件" }),
          bubble({ band: "#e0f3e6", ink: "#1d6236", tone: "#378252", status: "已核准", title: "請假申請", rows: [["假別", "特休"], ["時間", "1/7（四）08:00 – 1/8（五）16:00"], ["時數", "16 小時"]], action: "開啟這件" })].join("")}</div></div>`)
      await shoot(chat, "line-message", chat.locator("#chat"), [chat.locator("[data-status]").first(), chat.locator("[data-facts]").first(), chat.locator("[data-action]").first()], { margin: 0 })
    },

    async attendance(browser) {
      const page = await open(browser, "clerk", "/attendance")
      const summary = panel(page, "attendance-month"), calendar = page.getByRole("region", { name: "出勤月曆" })
      const details = page.locator("section").filter({ has: page.getByRole("list", { name: "申請", exact: true }) }).last()
      await shoot(page, "attendance-month", summary, [page.getByRole("group", { name: "出勤月份" }), summary.locator("dl, ul").first()])
      const late = page.locator("[data-slot=calendar-day][aria-label*=遲到]").first(), missing = page.locator("[data-slot=calendar-day][aria-label*=缺卡]").first()
      await shoot(page, "attendance-calendar", calendar, [late, missing, calendar.getByRole("list").last()])
      const worked = page.locator("[data-slot=calendar-day][aria-label*=請假]").last()
      await worked.click()
      await settled(page)
      await shoot(page, "attendance-day", [calendar, details], [worked, details.locator("dl").first()])
      await missing.click()
      await settled(page)
      await shoot(page, "attendance-apply", details, [details.getByText("缺下班卡"), details.getByRole("list", { name: "申請", exact: true })], { margin: 16 })
    },

    async corrections(browser) {
      const page = await open(browser, "clerk", "/corrections", { height: 1100 })
      const shifts = panel(page, "corrections-shifts"), applications = panel(page, "corrections-applications")
      const ask = button(shifts, /^申請/).first()
      await shoot(page, "corrections-list", [panel(page, "corrections-month"), shifts], [page.getByRole("group", { name: "補打卡月份" }), shifts.getByText("下班缺卡"), ask])
      await ask.click()
      const form = dialog(page)
      await form.locator("textarea:not([aria-hidden])").fill("下班時忘記打卡")
      await unfold(page)
      const time = form.locator("fieldset, section, li, div").filter({ has: page.getByRole("checkbox", { name: "下班" }) }).last()
      await shoot(page, "corrections-form", form, [[time, form.getByText("原判定 缺卡"), form.getByRole("group", { name: /下班時間/ }).or(form.getByLabel("下班時間")).first()], form.locator("textarea:not([aria-hidden])"), button(form, "送出申請")], { margin: 24 })
      await button(form, "送出申請").click()
      await form.getByText("已送出").first().waitFor()
      await button(form, /完成|關閉/).first().click()
      await settled(page)
      const sent = item(page, applications, "下班 缺卡")
      await shoot(page, "corrections-sent", applications, [sent.getByText(/簽核|待/).first(), sent.getByRole("link", { name: /查看/ }).or(button(sent, /查看/)).first()])

      await answer(browser, "office", "corrections", "陳大文", "退回", "請改填實際離開的時間")
      const back = await open(browser, "clerk", "/corrections", { height: 1100 })
      const returned = item(back, panel(back, "corrections-applications"), "已退回")
      await returned.getByRole("link", { name: /查看/ }).or(button(returned, /查看/)).first().click()
      await back.getByText("修改後重新送出").first().waitFor()
      await settled(back)
      const events = back.locator("main section").last()
      await shoot(back, "corrections-returned", [back.locator("main section").first(), events], [events.getByText("請改填實際離開的時間").last(), button(back, "修改後重新送出"), button(back, "取消申請")])
    },

    async overtime(browser) {
      const page = await open(browser, "clerk", "/overtime", { height: 1100 })
      const list = panel(page, "overtime-month"), add = button(page, "新增申請").first()
      await shoot(page, "overtime-page", [page.locator("main header, main > div > *").first(), add, list], [add, list.getByText("每月上限").locator("..")])
      await add.click()
      await dialog(page).getByRole("combobox", { name: /加班日期/ }).first().click()
      await page.getByRole("option", { name: /12 月 29 日|打卡/ }).filter({ hasText: /29 日/ }).first().click()
      const form = dialog(page)
      await form.locator("textarea:not([aria-hidden])").fill("月底結帳")
      await unfold(page)
      const at = (text) => form.getByText(text, { exact: true }).first()
      await shoot(page, "overtime-when", [form.locator("h2").first(), form.getByText("加班日期").first(), form.getByText("事後補申請").last()],
        [form.getByRole("combobox").first(), form.getByText(/打卡 \d/).last(), [at("開始時間").or(form.getByText(/^開始時間/)).first(), form.getByRole("combobox").nth(2), form.getByRole("combobox").nth(4)]], { margin: 10 })
      await shoot(page, "overtime-send", [form.getByText(/^換成/).first(), form.locator("textarea:not([aria-hidden])"), form.getByText("簽核路徑").locator(".."), button(form, "送出申請")],
        [form.getByRole("radiogroup").last(), form.locator("textarea:not([aria-hidden])"), form.getByText("本月加班").locator("xpath=../.."), button(form, "送出申請")], { margin: 10 })
      await button(form, "送出申請").click()
      await form.getByText("已送出").first().waitFor()
      await button(form, /完成|關閉/).first().click()
      await settled(page)
      const sent = item(page, list, "12 月 29 日")
      await shoot(page, "overtime-sent", list, [sent, sent.getByRole("link", { name: /查看/ }).or(button(sent, /查看/)).first()])
      const done = item(page, list, "已認列 2 小時 30 分")
      await done.getByRole("link", { name: /查看/ }).or(button(done, /查看/)).first().click()
      await page.getByText("打卡與認列").first().waitFor()
      await settled(page)
      const result = panel(page, "overtime-result-title")
      await shoot(page, "overtime-counted", [panel(page, "overtime-content-title"), result], [row(result, "當天打卡"), row(result, "認列時數")])
    },

    async swap(browser) {
      const page = await open(browser, "nurse", `/leave?month=${month}`, { height: 1300 })
      const add = button(page, "新增申請").first()
      await add.click()
      const form = dialog(page)
      await form.getByText("調班", { exact: true }).first().click()
      await pick(page, "調班日期", new RegExp(`^${Number(month.slice(5))} 月 1[4-9] 日`))
      const person = form.getByPlaceholder("輸入同仁姓名")
      await shoot(page, "swap-day", form, [form.getByRole("radiogroup").first(), form.getByRole("combobox", { name: "調班日期" })], { margin: 24 })
      await button(form, "顯示可調班的同仁").click()
      await page.getByRole("option", { name: /林小晴/ }).first().waitFor()
      await settled(page)
      await shoot(page, "swap-person", [form, page.getByRole("option").first().locator("xpath=../..")], [person, page.getByRole("option", { name: /林小晴/ }).first(), page.getByRole("option", { name: /改到自己的休假日/ }).first()], { margin: 24, open: true })
      await page.getByRole("option", { name: /林小晴/ }).first().click()
      await settled(page)
      await form.getByRole("combobox").last().click()
      await page.getByRole("option", { name: /1[6-9] 日/ }).first().click()
      await form.getByText("交換後的班表", { exact: true }).waitFor()
      await form.getByRole("textbox", { name: "調班說明" }).fill("家中有事")
      await page.waitForTimeout(1200)
      await unfold(page)
      await shoot(page, "swap-check", form, [form.getByRole("combobox").last(), form.getByText("交換後的班表", { exact: true }).locator(".."), form.getByText("簽核路徑").last().locator(".."), button(form, "送出申請").last()], { margin: 24 })

      const asked = await open(browser, "nurse", `/leave?month=${month}`, { width: 860, height: 1300 })
      const swap = asked.locator("li").filter({ has: button(asked, /^同意/) }).filter({ hasText: "想和你調班" }).last()
      await shoot(asked, "swap-answer", swap, [swap.locator("ul").nth(1), button(swap, /^同意/), button(swap, /^不同意/)], { margin: 12 })

      const own = await open(browser, "nurse", `/leave?month=${month}`, { height: 1300 })
      await button(own, "新增申請").first().click()
      const other = dialog(own)
      await other.getByText("調班", { exact: true }).first().click()
      await pick(own, "調班日期", new RegExp(`^${Number(month.slice(5))} 月 1[4-9] 日`))
      await button(other, "顯示可調班的同仁").click()
      await own.getByRole("option", { name: /改到自己的休假日/ }).first().click()
      await settled(own)
      await other.getByRole("combobox").last().click()
      await own.getByRole("option").nth(2).click()
      await other.getByText("調整後的班表", { exact: true }).waitFor()
      await own.waitForTimeout(1200)
      await unfold(own)
      await shoot(own, "swap-own", other, [other.getByRole("combobox").nth(1), other.getByRole("combobox").last(), other.getByText("調整後的班表", { exact: true }).locator("..")], { margin: 24 })
    },

    async leave(browser) {
      const page = await open(browser, "nurse", `/leave?month=${month}`, { height: 1300 })
      const summary = page.locator("section").filter({ hasText: "特休餘額" }).filter({ has: button(page, "新增申請") }).last()
      const add = button(summary, "新增申請"), calendar = panel(page, "leave-calendar-title")
      await shoot(page, "leave-page", [summary, calendar, calendar.locator("..")], [[summary.getByText("特休餘額").locator(".."), summary.getByText("補休餘額").locator("..")], calendar.locator("[role=grid]").first(), add])
      await add.click()
      const form = dialog(page)
      await pick(page, "假別", /^事假/)
      await pick(page, "開始日期", new RegExp(`^${Number(month.slice(5))}/2[0-9]`))
      await form.locator("textarea:not([aria-hidden])").first().fill("家中有事")
      await unfold(page)
      const cover = form.getByRole("combobox", { name: /的代班人$/ }).first()
      await shoot(page, "leave-form", [form.locator("h2").first(), form.getByRole("radiogroup").first(), cover, form.getByText("受影響班次").locator("..")],
        [form.getByRole("radiogroup").nth(1), form.getByRole("combobox").first(), form.locator("fieldset").first(), form.locator("fieldset").nth(1), form.getByText("受影響班次").locator("..").getByRole("status")], { margin: 10 })
      await cover.click()
      await page.getByRole("option").nth(1).click()
      await form.getByText("代班後的班表", { exact: true }).waitFor()
      await page.waitForTimeout(1200)
      await shoot(page, "leave-cover", [form.getByText("受影響班次").locator(".."), button(form, "送出申請")], [cover, form.getByText("代班後的班表", { exact: true }).locator(".."), form.getByText("簽核路徑").locator(".."), button(form, "送出申請")], { margin: 10 })
      await button(form, "送出申請").click()
      await form.getByText("已送出").first().waitFor()
      await button(form, /完成|關閉/).first().click()
      await settled(page)
      const applications = panel(page, "leave-applications"), sent = item(page, applications, "事假")
      await sent.getByRole("link", { name: /查看/ }).or(button(sent, /查看/)).first().click()
      await page.getByText("簽核關卡").first().waitFor()
      await settled(page)
      const detail = page.locator("main section")
      await shoot(page, "leave-sent", [detail.first(), detail.filter({ hasText: "簽核關卡" }).last()], [detail.first().locator("h2").locator("..").locator("> :last-child"), button(page, /取回/).first(), detail.filter({ hasText: "簽核關卡" }).last()])

      const asked = await open(browser, "nurse", `/leave?month=${month}`, { width: 860, height: 1300 })
      const waits = asked.locator("li").filter({ has: button(asked, /^同意/) }).filter({ hasText: "代班" }).last()
      await shoot(asked, "leave-answer", waits, [waits.locator("ul").nth(1), button(waits, /^同意/), button(waits, /^不同意/)], { margin: 12 })

      const long = await open(browser, "nurse", `/leave?month=${month}`, { height: 1300 })
      await button(long, "新增申請").first().click()
      const days = dialog(long)
      await days.getByText("長假", { exact: true }).click()
      await pick(long, "假別", /^育嬰/)
      const later = new Date(`${month}-01T00:00Z`)
      for (const [index, months] of [[0, 2], [1, 5]]) {
        const date = new Date(later); date.setUTCMonth(date.getUTCMonth() + months + (index ? 1 : 0), index ? 0 : 1)
        const parts = days.locator("[class*=longDate]").nth(index).getByRole("spinbutton")
        const text = date.toISOString().slice(0, 10).split("-")
        for (const [place, part] of text.entries()) { await parts.nth(place).click(); await long.keyboard.type(part) }
      }
      await long.waitForTimeout(1200)
      await unfold(long)
      await shoot(long, "leave-long", days, [days.getByRole("radiogroup").nth(1), days.locator("[class*=longDays]"), days.getByText("受影響班次").locator("..")], { margin: 24 })

      const again = await open(browser, "nurse", `/leave?month=${month}`, { height: 1300 })
      const taken = item(again, panel(again, "leave-applications"), "特休")
      await taken.getByRole("link", { name: /查看/ }).or(button(taken, /查看/)).first().click()
      await button(again, "申請銷假").click()
      await dialog(again).getByText("提前結束", { exact: true }).click()
      await again.waitForTimeout(600)
      const last = dialog(again).getByRole("combobox").first()
      if (await last.count()) { await last.click(); await again.getByRole("option").first().click() }
      await again.waitForTimeout(1000)
      await unfold(again)
      const cancel = dialog(again)
      await shoot(again, "leave-cancel", cancel, [cancel.getByRole("radiogroup").first(), cancel.getByRole("combobox").first(), cancel.getByText("恢復的班次").locator(".."), button(cancel, "送出")], { margin: 24 })
    },

    async calendar(browser) {
      const page = await open(browser, "clerk", `/calendar?month=${month}`, { height: 1200 })
      const top = panel(page, "calendar-month"), grid = page.getByRole("region", { name: "全院月曆" })
      await shoot(page, "calendar-month", [top, grid], [page.getByRole("group", { name: "行事曆月份" }), top.getByText("放假", { exact: true }).locator("xpath=../.."), day(page, `${month}-01`), grid.getByRole("list", { name: "圖例" })])
      await day(page, `${month}-14`).click()
      await settled(page)
      const details = page.locator("#calendar-day").locator("xpath=ancestor-or-self::section[1]")
      const agenda = page.locator("#calendar-agenda").locator("xpath=ancestor-or-self::section[1]")
      await shoot(page, "calendar-day", [grid, details, agenda], [day(page, `${month}-14`), details, agenda])
      await button(page, "全年工時").click()
      await unfold(page)
      await shoot(page, "calendar-year", dialog(page), [dialog(page).locator("tbody tr").first(), dialog(page).locator("tr").last()], { margin: 24 })
    },

    async "org-chart"(browser) {
      const page = await open(browser, "clerk", "/org-chart")
      const tree = page.getByRole("region", { name: "組織樹" }), search = page.getByPlaceholder(/輸入姓名/)
      const ward = tree.getByRole("treeitem", { name: /示範病房/ }).last()
      await shoot(page, "org-tree", [search, tree], [button(page, "全部收合"), ward, tree.getByRole("list", { name: "圖例" })])
      await tree.getByText("示範病房", { exact: true }).click()
      await unfold(page)
      const window = dialog(page), boss = window.locator("li", { hasText: "王小美" }).first()
      await shoot(page, "org-members", window, [boss, window.locator("li", { hasText: "李小華" }).first().getByText(/分機/).first()], { margin: 24 })
      await button(window, "關閉").click()
      await settled(page)
      await search.fill("李小華")
      await settled(page)
      const results = page.getByRole("region", { name: "搜尋結果" })
      await shoot(page, "org-search", [search, button(page, "全部收合"), results], [search, results.getByText("李小華").first().locator("xpath=ancestor::li[1]")])
    },

    async "unit-attendance"(browser) {
      const page = await open(browser, "chief", "/unit-attendance")
      const top = panel(page, "unit-period"), working = panel(page, "unit-working"), bar = page.getByRole("region", { name: /^選擇檢視/ })
      await shoot(page, "unit-day", [bar, top, working], [top, item(page, working, "王小美"), page.locator("section[class*=away]").first()].slice(0, 2))
      const missed = await open(browser, "chief", `/unit-attendance?view=month`)
      const table = panel(missed, "unit-month")
      const last = missed.getByRole("region", { name: /^選擇檢視/ })
      await shoot(missed, "unit-month", [last, table], [last.getByText("月", { exact: true }).last(), last.getByRole("combobox").last(), table.getByRole("list", { name: "圖例" }), table.locator("tbody tr").first()])
      await missed.locator("main").getByText("劉小雨").first().click()
      await missed.getByRole("region", { name: "出勤月曆" }).waitFor()
      await settled(missed)
      const absent = missed.locator("[data-slot=calendar-day][aria-label*=缺卡]").first()
      await absent.click()
      await settled(missed)
      const calendar = missed.getByRole("region", { name: "出勤月曆" })
      await shoot(missed, "unit-person", [panel(missed, "attendance-month"), calendar, missed.locator("main section").last()], [panel(missed, "attendance-month").locator("dl, ul").first(), absent, missed.locator("main section").last()])

      const date = (await absent.getAttribute("data-value"))
      const past = await open(browser, "chief", `/unit-attendance?date=${date}`)
      const where = past.getByRole("region", { name: /^選擇檢視/ })
      await shoot(past, "unit-choose", [where, panel(past, "unit-period"), item(past, panel(past, "unit-working"), "劉小雨")], [where.getByRole("group", { name: "出勤期間" }), where.getByRole("combobox").last(), item(past, panel(past, "unit-working"), "劉小雨")])
    },

    async "monthly-report"(browser) {
      const page = await open(browser, "executive", "/monthly-report")
      const bar = page.getByRole("region", { name: "選擇月份與單位" }), chart = panel(page, "chart-title")
      const kinds = page.getByRole("navigation", { name: "月報內容" }), items = page.getByRole("navigation", { name: "圖表項目" })
      await shoot(page, "report-chart", [bar, chart], [kinds, chart.getByText("示範病房").first().locator("xpath=ancestor::*[self::a or self::button or self::li][1]"), chart.getByText(/^行事曆工時/).first()])
      await items.getByText("加班").click()
      await page.waitForTimeout(800)
      await chart.getByText("示範行政組").first().click()
      await page.getByText("全院單位").waitFor()
      await settled(page)
      await shoot(page, "report-unit", [bar, chart], [items, chart.getByText("全院單位").locator("xpath=ancestor-or-self::*[self::a or self::button][1]"), chart.getByText("排序").locator("..")])

      const table = await open(browser, "executive", "/monthly-report?view=shifts", { height: 1100 })
      const top = table.getByRole("region", { name: "選擇月份與單位" }), first = table.locator("main section[data-month-part]").first()
      await shoot(table, "report-shifts", [top, first], [first.locator("thead th").nth(1), first.locator("tbody tr").nth(1), first.locator("tr").last()])
      await first.getByText("張心怡").first().click()
      await dialog(table).waitFor()
      await unfold(table)
      await shoot(table, "report-person", dialog(table), [dialog(table).locator("li, tr").first(), dialog(table).locator("li, tr").nth(1)], { margin: 24 })
      await table.keyboard.press("Escape")
      await settled(table)
      await shoot(table, "report-export", [top, table.getByRole("navigation", { name: "月報內容" })], [top.getByRole("combobox").last(), top.getByText("匯出 Excel").locator("..")])
    },

    async approvals(browser) {
      const page = await open(browser, "head", "/approvals?type=leave")
      const types = page.getByRole("navigation", { name: "簽核類型" }), waiting = panel(page, "leave-waiting")
      await shoot(page, "approvals-list", [types, waiting, panel(page, "leave-notices")], [types, item(page, waiting, "周小玲"), panel(page, "leave-notices").locator("h2")])
      await waiting.locator("a", { hasText: "周小玲" }).first().click()
      await page.getByText("當月工時").first().waitFor()
      await settled(page)
      const title = panel(page, "leave-review-title"), content = panel(page, "leave-review-content"), hours = panel(page, "leave-review-hours")
      await shoot(page, "approvals-case", [title, content, hours], [content, hours, [title.getByRole("button").first(), title.getByRole("button").last()]])
      for (const [name, decision] of [["approvals-approve", "核准"], ["approvals-return", "退回"]]) {
        await button(title, new RegExp(`^${decision}`)).first().click()
        await settled(page)
        const ask = dialog(page).or(page.locator("dialog[open]")).last()
        if (decision === "退回") await ask.locator("textarea:not([aria-hidden])").fill("請附上回診的時間")
        await shoot(page, name, ask, [ask.locator("textarea:not([aria-hidden])"), ask.locator("button[type=submit]")], { margin: 24 })
        await ask.getByRole("button", { name: /返回|取消/ }).first().click()
        await settled(page)
      }

      const chief = await open(browser, "chief", "/approvals", { width: 1440, height: 1000 })
      await chief.locator("main a", { hasText: "示範病房" }).first().click()
      await chief.locator("tfoot").waitFor()
      await settled(chief)
      const sheet = chief.locator("section").filter({ has: chief.locator("tfoot") }).last()
      const review = chief.locator("main section").first()
      await shoot(chief, "approvals-roster", [review, sheet], [[review.getByRole("button").first(), review.getByRole("button").last()], sheet.locator("[class*=sheet-status][class*=cards] > *").last(), sheet.locator("tfoot")])
      await button(review, /^核准/).first().click()
      await settled(chief)
      const ask = dialog(chief).or(chief.locator("dialog[open]")).last()
      await ask.locator("label", { hasText: "院級知會" }).click()
      await shoot(chief, "approvals-hospital", ask, [ask.getByRole("radiogroup"), ask.locator("button[type=submit]")], { margin: 24 })
      await ask.getByRole("button", { name: /返回|取消/ }).first().click()
      const recent = chief.locator("section").filter({ hasText: "最近處理" }).last()
      await chief.goto(`${site}/approvals`)
      await settled(chief)
      await shoot(chief, "approvals-recent", recent, [recent.locator("li").filter({ hasText: "1 月班表" }).first(), recent.getByText("已生效").first()], { height: 330 })
    },
  }
}
