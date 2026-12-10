# 全院行事曆第二步：活動、公告與首頁公告 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 維護者可新增、編輯、刪除院內活動與公告；公告期間內的公告顯示在工作台首頁上方。

**Architecture:** 第一步的 `hr.calendar_entry` 已能存放三種事項，查看頁也已顯示活動與公告。這一步以第二步 migration 擴充唯一的寫入入口 `hr.calendar_change`，新增首頁讀取公告的 `hr.calendar_announcements`；網頁伺服器沿用 `POST /api/calendar` 與相同的欄位檢查，頁面加上新增選單、活動與公告表單，首頁加上公告區塊。

**Tech Stack:** PostgreSQL 17（schema `hr`）、Next.js 16 / React 19、UI SDK（menu、switch、textarea、select、date-input、dialog）、GSAP + `@gsap/react`、Node test runner、pytest。

**Spec:** `docs/superpowers/specs/2026-12-10-hospital-calendar-design.md`（§7–§9、§11 第二步 migration、§13、§14；含使用者於第二步確認的決定）

## Global Constraints

- 只異動 schema `hr`；migration 以 `SET LOCAL ROLE hr;` 開頭、`RESET ROLE;` 結尾，版本 `20261210200000_add_calendar_events_and_announcements`，在 `db_migrations.hr` 記錄 sha256（去除 CR）。不改資料表、欄位、索引、限制、觸發器，不寫入任何資料。
- 正式環境為 Supabase `wjcch`（`tbulauezaixdjzdcqsem`），網頁寫入經 `hr_web_pilot`；不在正式環境建立測試員工。
- 活動：名稱 1–40 字；開始日、結束日；全天或起訖時間（`HH:MM`，小時 00–23，分鐘 00/10/20/30/40/50）；同日時結束晚於開始；地點 0–40 字；說明 0–1000 字。
- 公告：標題 1–40 字；公告開始日、公告結束日；內容 1–1000 字。
- 起訖最長 366 天（`end - start <= 365`），日期在 2020-01-01 至 2050-12-31。文字去除前後空白（含全形空白），空字串視為未填。
- 錯誤訊息（資料庫與網頁一致）：
  - 活動名稱「請填寫活動名稱，最多 40 字。」；公告標題「請填寫公告標題，最多 40 字。」
  - 開始日「請選擇開始日期。」；結束日「請選擇結束日期。」；範圍「日期須在 2020 至 2050 年之間。」
  - 順序「結束日期不能早於開始日期。」；長度「期間最長 366 天。」
  - 時間「請選擇開始時間。」「請選擇結束時間。」「結束時間須晚於開始時間。」
  - 地點「地點最多 40 字。」；活動說明「說明最多 1000 字。」；公告內容「請填寫公告內容，最多 1000 字。」
- 介面依 AGENTS.md：UI SDK、§2.4（placeholder 說明、星號、即時檢查、48 px 觸控、24 小時制 10 分鐘間距）、§2.5（按鈕樣式與圖示）、§2.6（視覺設計）。動效用 GSAP，支援減少動態效果，卸載時清理。
- 月曆小圓點：活動期間每天與公告開始日；公告期間每天的當日明細仍列出公告。首頁最多 3 則公告，超過時顯示「查看全部 N 則公告」。

## Review Focus

- 編輯既有事項時送來不同類別（例如把節日 id 當活動送）應回 404，不得改變類別。
- 活動從「指定時間」改回全天時，起訖時間要清空；從全天改指定時間但未選時間，不得送出。
- 跨年活動或公告（12/30–1/2）在兩個月份與首頁的日期顯示正確。
- 公告結束日當天仍顯示在首頁，隔天不顯示（台北時間）。
- 長內容（1000 字、含換行）在明細完整顯示、首頁只顯示兩行，且不造成橫向捲動。

---

### Task 1: 第二步 migration 與資料庫測試

**Files:**
- Create: `database/migrations/20261210200000_add_calendar_events_and_announcements.sql`
- Modify: `database/tests/test_hospital_calendar.py`

**Interfaces:**
- Produces: `hr.calendar_change(p_login bytea, p_request jsonb)` 接受 `entry.kind` 為 `event`／`announcement`：
  - 活動 `{ id, revision, kind: "event", title, startDate, endDate, startTime, endTime, location, content }`。
  - 公告 `{ id, revision, kind: "announcement", title, startDate, endDate, content }`。
  - 欄位錯誤回 `{ status: 422, field, error }`，`field` 為 `title`、`startDate`、`endDate`、`startTime`、`endTime`、`location`、`content`。
- Produces: `hr.calendar_announcements(p_login bytea) RETURNS jsonb` 回傳 `{ today, announcements: [{ id, title, startDate, endDate, content }] }`，依開始日由新到舊（同日依 id 由新到舊）；未登入或離職回 `{ status: 401, error: "請重新登入。" }`。

- [ ] **Step 1: 寫失敗的測試**
  - `test_holiday_save_rules` 中活動參數改為缺結束日，預期 `{"status": 422, "field": "endDate", "error": "請選擇結束日期。"}`。
  - `test_event_lifecycle`：新增全天活動、改為 14:00–16:00 並填地點、刪除；回傳月份含活動、`revision` 遞增、`updatedBy` 為操作者；異動紀錄依序為 created／updated／deleted，欄位使用 `startTime`、`location` 等名稱。
  - `test_announcement_lifecycle`：新增、修改內容、刪除公告。
  - `test_event_and_announcement_rules`（參數化）：上列每則錯誤訊息各一例，含 `08:05`、`24:00`、同日 10:00–09:00、只填一個時間、`end - start = 366`、2051 年、全形空白名稱、41 字地點、1001 字說明、公告缺內容；公告帶地點或時間回 GENERIC。每例都不寫入資料。
  - `test_entry_kind_is_kept`：以節日 id 送活動、以活動 id 送公告都回 GONE。
  - `test_event_permissions_and_revision`：一般員工 FORBIDDEN、舊版本 STALE。
  - `test_announcements_for_today`：今天開始、今天結束、跨今天的公告會列出並依開始日由新到舊；昨天結束、明天開始、已刪除與活動不列出；未登入與離職回 401；留職停薪可讀。
  - `test_calendar_objects_are_private`：函式清單加入 `("calendar_announcements", True, "hr", granted)`。
- [ ] **Step 2: 執行測試確認失敗**（在測試映像以 pytest 單獨執行此檔）。Expected：新測試失敗、既有測試通過。
- [ ] **Step 3: 寫 migration**：`CREATE OR REPLACE FUNCTION hr.calendar_change`（保留第一步全部行為與權限）並依上列規則驗證活動與公告；`CREATE FUNCTION hr.calendar_announcements`（`SECURITY DEFINER`、`STABLE`、`search_path = pg_catalog`）；撤銷 PUBLIC 與網頁角色權限，`hr_web_pilot` 存在時授予 EXECUTE。
- [ ] **Step 4: 套用到 `wjcch_db_test` 並寫入 journal，重跑測試**。Expected：全部通過。
- [ ] **Step 5: Commit** `Add events and announcements to the hospital calendar database`

### Task 2: 網頁的欄位檢查、請求格式與首頁讀取

**Files:**
- Modify: `web/lib/hospital-calendar.ts`, `web/lib/hospital-calendar.test.ts`, `web/lib/hospital-calendar-db.ts`

**Interfaces:**
- Consumes: Task 1 的請求與回應格式。
- Produces（`web/lib/hospital-calendar.ts`）：
  - `type CalendarField = "title" | "startDate" | "endDate" | "startTime" | "endTime" | "location" | "content"`；`CalendarError.field?: CalendarField`。
  - `type EventInput`、`type AnnouncementInput`；`CalendarRequest` 的 save entry 為 `HolidayInput | EventInput | AnnouncementInput`。
  - `entryTitleLimit = 40`、`locationLimit = 40`、`contentLimit = 1000`、`calendarMinutes = ["00","10","20","30","40","50"]`。
  - `eventFieldErrors(input: { title; startDate; endDate; allDay: boolean; startTime; endTime; location; content }): Partial<Record<CalendarField, string>>`。
  - `announcementFieldErrors(input: { title; startDate; endDate; content }): Partial<Record<CalendarField, string>>`。
  - `dayHasMark(entries: CalendarEntry[], date: string): boolean`（活動涵蓋該日，或公告開始日）。
  - `type ActiveAnnouncement = { id; title; startDate; endDate; content }`；`type HomeAnnouncements = { today: string; announcements: ActiveAnnouncement[] }`。
- Produces（`web/lib/hospital-calendar-db.ts`）：`readAnnouncements(mode: RosterMode): Promise<HomeAnnouncements | undefined>`，失敗或未登入回 `undefined`。

- [ ] **Step 1: 寫失敗的測試**：兩個欄位檢查函式各訊息一例（含全形空白、`end - start = 365` 可、366 不可、跨年）；`parseCalendarRequest` 接受合法活動與公告並去空白、空字串轉 `null`、全天時時間為 `null`，拒絕公告帶地點、錯誤時間格式、id 與 revision 只給一個；`dayHasMark` 對活動中間日為真、公告第二天為假。
- [ ] **Step 2: 執行 `npm test` 確認失敗。**
- [ ] **Step 3: 實作上列函式與型別；`readAnnouncements` 以 `SELECT hr.calendar_announcements($1)` 讀取。**
- [ ] **Step 4: `npm run typecheck && npm test` 通過。**
- [ ] **Step 5: Commit** `Check calendar events and announcements on the web server`

### Task 3: 活動與公告的表單與維護

**Files:**
- Create: `web/components/calendar-entry-form.tsx`
- Modify: `web/components/calendar-editor.tsx`, `web/components/hospital-calendar.tsx`, `web/components/hospital-calendar.module.css`

**Interfaces:**
- Consumes: Task 2 的檢查函式、`CalendarField`、`dayHasMark`。
- Produces: `EditorView` 增加 `{ kind: "event" | "announcement"; entry?: CalendarEntry; date: string }` 與 `{ kind: "deleteEntry"; entry: CalendarEntry }`。

- [ ] **Step 1: 讀取 Modern Web Guidance（多行輸入框、選單、表單檢查）與 UI SDK 的 menu、switch、textarea 文件。**
- [ ] **Step 2: 新增選單**：頂端「新增節日」改為「新增」，與當日明細的「新增」都開啟 UI SDK Menu（節日、活動、公告，各配圖示），選取後開啟對應表單，日期帶入選取日。
- [ ] **Step 3: `EventForm`、`AnnouncementForm`**：欄位、placeholder、星號與即時檢查依 Global Constraints；全天以 Switch 切換，時間以小時與分鐘兩個 Select；說明與內容用 Textarea；伺服器欄位錯誤對應到欄位，焦點移到第一個錯誤。
- [ ] **Step 4: 當日明細**：活動與公告加「編輯」「刪除」與「最後修改」；刪除確認依類別說明；完成對話框顯示結果。
- [ ] **Step 5: 小圓點改用 `dayHasMark`，圖例改為「有活動或公告開始」。**
- [ ] **Step 6: `npm run typecheck && npm test` 通過。Commit** `Add and edit events and announcements on the hospital calendar`

### Task 4: 首頁公告

**Files:**
- Create: `web/components/home-announcements.tsx`, `web/components/home-announcements.module.css`
- Modify: `web/components/calendar-art.tsx`, `web/components/portal.tsx`, `web/app/page.tsx`, `web/components/hospital-calendar.tsx`

**Interfaces:**
- Consumes: `readAnnouncements`、`HomeAnnouncements`、`dateRangeLabel`。
- Produces: `Dashboard` 新增 `announcements?: HomeAnnouncements`；當日明細區塊 `id="calendar-day"`。

- [ ] **Step 1: 讀取 Modern Web Guidance（多行截斷）。**
- [ ] **Step 2: `AnnouncementArt` 插圖與 `HomeAnnouncements` 元件**：標題、公告期間、內容前兩行；標題連結覆蓋整張卡片，開啟 `/calendar?date=今天#calendar-day`；最多 3 則，超過時顯示「查看全部 N 則公告」；沒有公告不顯示；進場依序淡入（GSAP，減少動態效果時不動）。
- [ ] **Step 3: `app/page.tsx` 在資料庫模式讀取公告並傳給 `Dashboard`，放在標題下方、「個人服務」上方。**
- [ ] **Step 4: `npm run typecheck && npm test && npm run build` 通過。Commit** `Show current announcements on the home page`

### Task 5: 驗證、文件與上線

**Files:**
- Modify: `docs/development-requirements.md`（§2.5 按鈕清單、§3.7）

- [ ] **Step 1: 瀏覽器檢查（本機 web-line-test）**：管理者新增、編輯、刪除活動與公告；即時檢查；首頁公告（含 4 則以上）、連結捲到當日明細；320 px、200% 文字、鍵盤；非編輯者看不到維護操作且儲存被拒；主控台無錯誤。檢查後刪除測試資料（本機）。
- [ ] **Step 2: 資料庫完整測試與 `npm run build`。**
- [ ] **Step 3: 更新文件並 Commit** `Describe calendar events and announcements in the requirements`
- [ ] **Step 4: 以 Supabase MCP 套用 migration 到正式環境並寫入 journal，比對函式指紋與權限。**
- [ ] **Step 5: 推送 `main`，確認 Vercel READY 與 `/calendar`、首頁可開啟。**
