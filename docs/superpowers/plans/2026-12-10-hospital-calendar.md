# 全院行事曆（第一步：行事曆與節日）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 全院同仁可在 `/calendar` 查看月曆、農曆節氣、節日與每月工時；有「全院行事曆維護」使用權的人可增修刪節日並帶入國定假日。

**Architecture:** 節日、活動、公告共用 `hr.calendar_entry`，一個 `SECURITY DEFINER` 讀取函式與一個變更函式負責登入、權限、檢查與寫入；BEFORE 觸發器維護版本，AFTER 觸發器寫異動紀錄。農曆與節氣由香港天文台對照表產生的內建資料提供，工時與國定假日預填在網頁端計算。頁面沿用伺服器端依 `?month=` 換月，變更走 `/api/calendar`。

**Tech Stack:** PostgreSQL 17（本機 Docker `wjcch` 的 `wjcch_db_test`、Supabase `wjcch`）、pytest（`wjcch-collector-test:hr-modes`）、Next.js 16、React 19、UI SDK（Calendar、Dialog、Field、Input、Date Input、Menu、Button）、GSAP + `@gsap/react`、lucide-react、`pg`、Node test runner。

**Spec:** `docs/superpowers/specs/2026-12-10-hospital-calendar-design.md`

## Global Constraints

- 只異動 `hr` schema，以 `SET LOCAL ROLE hr`、`lock_timeout = '10s'` 建立物件；journal checksum 為 LF 文字的 SHA-256。
- 新表啟用 RLS、不授權給網站角色；新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot`，只把 `hr.calendar_overview(bytea, date)`、`hr.calendar_change(bytea, jsonb)` 授予 `hr_web_pilot`。
- 錯誤格式 `{ status, error, field? }`；欄位訊息網頁與資料庫一字不差（Task 3 的訊息表）。
- 月曆與編輯範圍 2020-01-01 至 2050-12-31；「今天」以 `Asia/Taipei` 計算；年份一律西元。
- 工時 =（當月天數 − 節日 − 週日 − 週六）× 8，節日逢週末仍另計。
- 介面使用 UI SDK；最小字級 `1rem`（月曆格沿用 `min(1em, 9cqi)` 的例外）、主要欄位標籤 `1.125rem`、觸控目標 ≥ 48 × 48 CSS px；配色用網站色票；插圖為對輔助科技隱藏的內嵌 SVG；GSAP 動效支援 `prefers-reduced-motion` 並在卸載時清理。
- 編輯權依實際登入判斷，不套用身分切換。正式環境 migration 不寫入節日。

## Review Focus

1. 2027 年 2 月的 2/6、2/7、2/28 為節日又是週末：仍各計一天，2 月放假 14 天、工時 112（`monthStats` 測試）。
2. 帶入國定假日時該年已有部分節日：只新增空白日期，既有名稱不變，回傳新增與略過筆數（`test_import_skips_taken_dates`）。
3. 兩人同時在同一天新增節日：一筆成功、一筆 409（`test_concurrent_holiday_keeps_one`）。
4. 以舊版本號儲存或刪除：409 且資料不變（`test_stale_revision_is_rejected`）。
5. 網址 `?month=2051-01` 或 `?date=2027-02-30`：404，不顯示空白月曆（`validCalendarMonth` / `validCalendarDate` 測試與頁面）。

---

### Task 1: 內建農曆與節氣資料

**Files:** Create `scripts/build-lunar-data.cjs`、`web/lib/lunar-data.ts`（產生）、`web/lib/lunar.ts`、`web/lib/lunar.test.ts`。

**Interfaces:** Produces `lunarRange = { first: "2020-01-01", last: "2050-12-31" }`；`lunarDate(date: string): { month: number; leap: boolean; day: number } | undefined`；`solarTerm(date: string): string | undefined`；`lunarCellText(date: string): string | undefined`（節氣 ＞ 初一顯示月份〔正月…十月、冬月、臘月、閏N〕＞ 農曆日〔初一…三十〕）；`lunarLabel(date: string): string | undefined`（如「農曆十二月廿八」「農曆閏四月初一」）；`lunarNewYear(year: number): string`；`lunarDateOf(year: number, month: number, day: number): string`（非閏月，該公曆年內）。

- [ ] 下載香港天文台 `T2019c.txt`–`T2051c.txt` 到 `.local/lunar-hko/`（不進 Git），寫產生腳本：解析每行公曆日期、農曆欄（「正月」「閏四月」等為月初）與節氣欄；輸出月初清單（`YYYYMMDD` + 月份 + 閏月標記）與 2020–2050 每年 24 節氣日（小寒起，每個兩位數），檔頭註明來源與「勿手動修改」。
- [ ] 寫測試：`2027 年春節為 2/6`（`lunarNewYear(2027) === "2027-02-06"`、`lunarDate("2027-02-05")` 為十二月廿九）、`2027 年逐月初一與院方行事曆相同`（1/8 十二月、3/8 二月、5/6 四月、11/28 十一月、12/28 十二月）、`2027 年 24 節氣`（1/5 小寒 … 12/22 冬至）、`閏月`（2020-05-23 為閏四月初一）、`月曆格文字`（2027-02-04 →「立春」、2027-02-06 →「正月」、2027-11-28 →「冬月」、2027-02-09 →「初四」）、`範圍外回 undefined`（2019-12-31、2051-01-01）。確認失敗後實作，`npm test` 通過。

### Task 2: 工時、國定假日預填與請求檢查

**Files:** Create `web/lib/national-holidays.ts`、`web/lib/national-holidays.test.ts`、`web/lib/hospital-calendar.ts`、`web/lib/hospital-calendar.test.ts`。

**Interfaces:**
- Consumes Task 1 的 `lunarNewYear`、`lunarDateOf`、`solarTerm`。
- Produces `nationalHolidays(year: number): { date: string; title: string }[]`（依日期排序，名稱：開國紀念日、小年夜、除夕、春節初一、春節初二、春節初三、和平紀念日、兒童節、清明節、勞動節、端午節、中秋節、教師節、國慶日、光復節、行憲紀念日）。
- Produces 型別 `CalendarKind = "holiday" | "event" | "announcement"`、`CalendarHoliday = { id; date; title; revision?; updatedAt?; updatedBy? }`、`CalendarEntry = { id; kind: "event" | "announcement"; title; startDate; endDate; startTime: string | null; endTime: string | null; location: string | null; content: string | null; revision?; updatedAt?; updatedBy? }`、`CalendarOverview = { month; today; canEdit; holidays: CalendarHoliday[]; entries: CalendarEntry[]; result?: { added: number; skipped: number } }`、`CalendarError = { status; error; field? }`。
- Produces `monthStats(month: string, holidayDates: string[]): { days; holidays; sundays; saturdays; off; hours }`、`yearStats(year: number, holidayDates: string[]): { months: (MonthStats & { month: string })[]; total: MonthStats }`、`validCalendarMonth(value: unknown): value is string`、`validCalendarDate(value: unknown): value is string`、`calendarSeason(month: string): "spring" | "summer" | "autumn" | "winter"`。
- Produces `CalendarRequest = { action: "save"; month; entry: { id: number | null; revision: number | null; kind: "holiday"; title; startDate } } | { action: "delete"; month; id; revision } | { action: "importHolidays"; month; year }`、`parseCalendarRequest(value: unknown): CalendarRequest | undefined`、`holidayFieldErrors(input: { title: string; startDate: string }): Partial<Record<"title" | "startDate", string>>`。

- [ ] 寫測試：`2027 年各月天數與工時`（spec §5 的 12 列與全年 120 天、1,960 小時）、`預填 2027 年`（spec §6 的 16 天）、`兒童節與清明同日`（2024 年兒童節 4/5、2025 年 4/3）、`除夕為廿九或三十`（2027 年 2/5、2026 年 2/16）、`月份與日期格式`（2051-01、2019-12、2027-13、2027-02-29 無效）、`請求解析`（名稱去頭尾空白含全形空白、超過 20 字、非整數 id、未知 action 皆拒絕）、`欄位訊息`。確認失敗後實作，`npm test` 通過。

### Task 3: 資料庫 migration

**Files:** Create `database/migrations/20261210180000_add_hospital_calendar.sql`、`database/tools/rollback-hospital-calendar.sql`、`database/tests/test_hospital_calendar.py`。

**Interfaces:**
- Produces `hr.calendar_overview(p_login bytea, p_month date) RETURNS jsonb`：`p_month` 須為月初且在 2020-01–2050-12，否則 400；未登入 401。回傳 Task 2 的 `CalendarOverview`（`holidays` 為該年全部有效節日，`entries` 為與當月重疊的有效活動與公告；`canEdit` 為 true 時才帶 `revision`、`updatedAt`、`updatedBy`〔姓名，直接改資料庫時為 null〕）。
- Produces `hr.calendar_change(p_login bytea, p_request jsonb) RETURNS jsonb`：請求同 Task 2 的 `CalendarRequest`，`importHolidays` 另帶 `items: [{ date, title }]`（由 API 依規則產生，1–30 筆）。成功回傳 `month` 的 overview，帶入時加 `result`。
- 訊息：401「請重新登入。」；403「您沒有編輯全院行事曆的權限。」；404「找不到這筆事項，可能已被刪除，請重新載入。」；409「這筆事項已被他人修改，請重新載入。」；409（field `startDate`）「這天已有節日「{名稱}」。」；422（field `title`）「請填寫節日名稱，最多 20 字。」；422（field `startDate`）「請選擇日期。」「日期須在 2020 至 2050 年之間。」；422「目前只能編輯節日。」「無法辨識要儲存的內容，請重新載入。」「預填的節日資料有誤，請重新載入。」。

- [ ] 寫測試：`test_overview_requires_sign_in_and_valid_month`、`test_anyone_signed_in_can_view`（一般員工 `canEdit` false 且不帶修改者）、`test_edit_access_follows_feature_access`（院級、部級、管理者可編；單位主管、一般員工 403；個別指定後可編；離職失去）、`test_feature_is_registered`、`test_holiday_save_rules`（參數化訊息）、`test_holiday_lifecycle`（新增、修改、刪除後不再列出，版本遞增，修改者正確）、`test_stale_revision_is_rejected`、`test_holiday_date_must_be_free`、`test_concurrent_holiday_keeps_one`、`test_import_skips_taken_dates`、`test_identity_switch_does_not_grant_edit`、`test_changes_are_recorded`（含直接改資料庫的 actor 為 null、刪除記為 deleted）、`test_entry_checks_by_kind`（直接 INSERT 違反類別限制的活動與公告被擋）、`test_calendar_objects_are_private`；確認失敗。
- [ ] 寫 migration（spec §11 #1–#8），以 `docker exec wjcch psql -U db_owner -d wjcch_db_test` 套用並寫入 journal，跑新測試與 `test_feature_access.py`。
- [ ] 寫回復 SQL，在測試庫交易內執行並確認物件與功能列移除後 ROLLBACK。

### Task 4: 網頁資料存取與 API

**Files:** Create `web/lib/hospital-calendar-db.ts`、`web/app/api/calendar/route.ts`。

**Interfaces:**
- Consumes Task 2、Task 3。
- Produces `readCalendar(mode: RosterMode, month: string): Promise<CalendarOverview | CalendarError>`、`changeCalendar(mode: RosterMode, request: CalendarRequest): Promise<CalendarOverview | CalendarError>`（`importHolidays` 時附上 `nationalHolidays(year)`；本機模式以 `BEGIN READ WRITE` 交易，結果有 `status` 時 ROLLBACK）。
- API `POST /api/calendar`：`isRosterMode` 以外 404；檢查 origin（403）與 JSON（415）；未登入 401；`parseCalendarRequest` 失敗 400；其餘照資料庫狀態碼回傳，`Cache-Control: no-store`。

- [ ] 實作後 `npm run typecheck` 通過。

### Task 5: 行事曆頁面、節日維護與首頁卡片

**Files:** Create `web/app/calendar/page.tsx`、`web/components/hospital-calendar.tsx`、`web/components/calendar-editor.tsx`、`web/components/calendar-art.tsx`、`web/components/hospital-calendar.module.css`；Modify `web/lib/features.ts`（`calendarFeature = { slug: "calendar", title: "全院行事曆", description: "查看節日、工時、院內活動與公告", icon: "calendarHeart", group: "personal" }`、`featureForPath`、`Feature`）、`web/components/portal.tsx`（圖示與「個人服務」卡片，`prefetch={false}`）。

**Interfaces:** Consumes Task 1、2、4。`HospitalCalendar({ overview, selectedDate })`；`CalendarEditor` 透過 `onChange(next: CalendarOverview)` 更新頁面。

- [ ] 先依 AGENTS.md 讀 Modern Web Guidance（月曆、對話框、容器查詢、減少動態）、UI SDK `llms.txt` 與 Calendar／Dialog／Menu／Field 文件、GSAP `gsap-core`／`gsap-react`／`gsap-performance` 技能。
- [ ] 頁面：未連資料庫沿用通用預覽；未登入顯示登入入口；`month`／`date` 無效 404；`date` 優先。抬頭（年月、放假天數、工時、節日／例假／休假、季節插圖）、上個月／全年工時／下個月、七欄月曆（週末、節日、今天、選取、事項圓點、農曆或節氣、寬螢幕節日名稱）、當日明細（節日圖示、空白插圖）、本月事項（連續節日合併）、全年工時對話框（含算法說明）、資料來源註記。
- [ ] 維護：有編輯權才顯示「新增節日」「帶入國定假日」與明細中的編輯、刪除；節日表單（日期 *、名稱 *，placeholder 寫字數，即時檢查）、刪除確認、帶入預覽（將新增／略過與既有名稱）、完成畫面；共用等待遮罩；409 時提示重新載入。
- [ ] 動效：切換月份依方向滑入（模組層記住上次月份）、抬頭數字與插圖進場；`gsap.matchMedia` 處理減少動態；`useGSAP` 清理。
- [ ] `npm run typecheck`、`npm test` 通過。

### Task 6: 驗證、文件與上線

**Files:** Modify `docs/development-requirements.md`（§2.3 行事曆管理者改為「全院行事曆維護」授權、§2.5 按鈕清單、§3.7 現行規則）。

- [ ] 本機 `web-line-test` 預覽：一般員工與管理者兩種身分，320 CSS px、200% 文字放大、鍵盤、觸控、減少動態、月曆七欄；帶入 2027 年核對 spec §5；截圖。
- [ ] 跑完整 `database/tests` 與 `npm test`、`npm run build`。
- [ ] 先以 Supabase MCP 套用 migration 到 `wjcch` 並寫入 `db_migrations.hr`（只新增物件，舊版網頁不受影響），確認函式、權限與功能列；再提交並推送 `main`，確認 Vercel 部署 READY 且 `/calendar` 可開啟。
