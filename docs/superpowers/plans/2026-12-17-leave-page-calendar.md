# 請假/調班頁改版（第 1 步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 「請假/調班」頁改為一列摘要、單位行事曆與以下拉選單挑選開始、結束的請假表單。

**Architecture:**
- `hr.leave_request_request` 的 `leaves` 多回傳 `leaveDays`：本人可請假的上班日與各段上下班時間。網頁由此產生日期與半小時時間選項。
- 行事曆沿用「我的班表」的單位班表讀取與月曆元件，只取已生效的日子。
- 代班人在第 1 步維持現行規則。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16、React 19、UI SDK（`calendar`、`select`、`dialog`、`input`、`button`）、GSAP、lucide、node:test

**Spec:** `docs/superpowers/specs/2026-12-17-leave-page-calendar-design.md`（第 5–7、9、10 節）

## Global Constraints

- 只異動 schema `hr`：先 `wjcch_db_test`，再 Supabase `tbulauezaixdjzdcqsem`，並以 `db_owner` 寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`，checksum 為檔案 sha256）。
- 被取代的 `hr.leave_request_request` 複製 `20261216120000_add_shift_swaps.sql` 的定義再修改；套用前後比對 `md5(pg_get_functiondef(...))`。
- migration 以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾，不寫入資料。
- 時間以台北時間計；表單的時間戳為 `YYYY-MM-DDTHH:MM`（台北）。
- 介面文字為繁體中文；說明只放 placeholder，必填以星號標示；觸控目標至少 48 × 48 CSS px；最小字級 `1rem`。
- 自己的班以紅色 `#b3261e` 標示，另以較粗的時間軸、「我」標籤與圖例辨識，不只靠顏色。

## Review Focus

- 跨午夜的班：開始時間列到「次日 06:00」，結束日仍是班次所屬那天。→ Task 2 測試 `crossing midnight`。
- 兩頭班的休息時段不能當開始或結束：12:00 只能當結束、13:00 只能當開始。→ Task 2 測試 `two-part shift`。
- 班次上下班不在半小時格線上（07:45–16:15）：列入 07:45 與 16:15，中間只列格點。→ Task 2 測試 `off-grid shift`。
- 修改後重新送出時原申請已超過 7 天：開始與結束清空，必須重選。→ Task 4 `initialLeaveValues` 測試。
- 資料庫尚未回傳 `leaveDays`（網頁先部署）：表單說明「暫時無法讀取可請假的日子」，不崩潰。→ Task 4。

---

### Task 1: `leaves` 回傳可請假的日子

**Files:**
- Create: `database/migrations/20261217180000_list_leave_days.sql`
- Create: `database/tools/rollback-leave-days.sql`
- Modify: `database/tests/test_leave_requests.py`
- Modify: `database/README.md`（新增一節，格式同「未排的日子視為休假」）

**Interfaces:**
- Produces: `leaves` 結果多一個 `leaveDays`: `[{ date: "YYYY-MM-DD", day: DayLabel, segments: [{ start, end }] }]`，依日期排序。`segments` 同 `hr.roster_effective_day` 的格式（`YYYY-MM-DDTHH:MM:SS+08:00`）。範圍：`greatest(所選月份第 1 天, 今天 - 7)` 到 `last_month` 月底；只列 `kind = 'work'` 且有時段的日子。

- [ ] **Step 1：寫測試** `test_leaves_lists_the_days_leave_can_start`：本人在今天前 8 天、前 7 天各一個白班，明天白班（8–12、13–17），後天大夜（22:00–次日 06:00），再隔天 `R`，再隔一天未排，下下個月第 3 天白班。以「今天前 7 天」所在月份查 `leaves`：
  - `[d["date"] for d in leaveDays] == [前 7 天, 明天, 後天, 下下個月第 3 天]`
  - 明天的 `segments` 經 `when()` 為 `[(at(明天,8), at(明天,12)), (at(明天,13), at(明天,17))]`，`day["kind"] == "work"`
  - 後天的 `segments` 為 `[(at(後天,22), at(後天,30))]`
- [ ] **Step 2：`.\scripts\hr-db.ps1 verify`**，預期新測試 FAIL（KeyError `leaveDays`）。
- [ ] **Step 3：寫 migration**，在 `leaves` 的 `jsonb_build_object` 加 `leaveDays`（`generate_series` 加 `hr.roster_effective_day`，同 `workDays` 的寫法）；回復腳本以 `20261216120000` 的定義重建並刪除 journal 列。
- [ ] **Step 4：套用 `wjcch_db_test` 後 `verify`**，全數通過。
- [ ] **Step 5：Commit**。

### Task 2: 時間選項

**Files:**
- Create: `web/lib/leave-times.ts`
- Create: `web/lib/leave-times.test.ts`
- Modify: `web/lib/leave-request.ts`（`LeaveDay` 型別、`MyLeaves.leaveDays?: LeaveDay[]`）

**Interfaces:**
- Produces:
  - `type LeaveDay = { date: string; day: DayLabel; segments: { start: string; end: string }[] }`
  - `type TimeChoice = { stamp: string; label: string }`，`stamp` 為台北 `YYYY-MM-DDTHH:MM`，`label` 為 `08:00` 或 `次日 06:00`
  - `leaveStartChoices(day: LeaveDay): TimeChoice[]`：每段的開始，加上段內晚於開始的半小時格點（不含段尾）
  - `leaveEndChoices(day: LeaveDay, after?: string): TimeChoice[]`：每段內早於段尾的格點與段尾，只留 `stamp > after`
  - `leaveDayLabel(day: LeaveDay): string`：`12/18（五）白班 08:00–17:00`，跨午夜為 `22:00–次日 06:00`

- [ ] **Step 1：寫測試**
  - `two-part shift`：8–12、13–17 的開始為 08:00…11:30、13:00…16:30（16 個），結束為 08:30…12:00、13:30…17:00（16 個）
  - `crossing midnight`：22:00–次日 06:00 的開始末項 `{ stamp: "<次日>T05:30", label: "次日 05:30" }`，結束末項 `{ stamp: "<次日>T06:00", label: "次日 06:00" }`
  - `off-grid shift`：07:45–16:15 的開始首兩項 07:45、08:00，結束末兩項 16:00、16:15
  - `after`：`leaveEndChoices(day, "<date>T13:00")` 首項 13:30
  - `leaveDayLabel` 兩例
- [ ] **Step 2：`npm.cmd test`**，預期 FAIL。
- [ ] **Step 3：實作**（以 `Date.parse` 換算分鐘，格點為台北分鐘數 `% 30 === 0`）。
- [ ] **Step 4：`npm.cmd test`** 通過。
- [ ] **Step 5：Commit**（與 Task 4 一起亦可）。

### Task 3: 單位行事曆

**Files:**
- Create: `web/lib/leave-calendar-db.ts`
- Create: `web/components/leave-calendar.tsx`
- Create: `web/components/leave-calendar.module.css`
- Modify: `web/components/roster-overview.tsx`（`RosterTimeTrack` 加 `own?: boolean`；`RosterDateDetails` 加 `ownId?: number`）
- Modify: `web/components/roster-draft.module.css`（`[data-own]` 樣式與強制色彩）

**Interfaces:**
- Produces:
  - `type LeaveUnitCalendar = { unitName: string; viewerId: number; people: RosterViewPerson[]; days: RosterDay[]; shifts: RosterShiftType[] }`
  - `readLeaveUnitCalendar(mode: RosterMode, employeeNo: string, month: string): Promise<LeaveUnitCalendar | undefined>`：`readRosterWorkspace(..., null)` 取所屬單位，`canUseRosterDrafts` 時並行 `readRosterUnitView` 與 `readRosterDraft`（只取 `shifts`），`days` 只留 `effective === true`；讀不到或例外時 `undefined`。
  - `LeaveCalendar({ month, today, firstMonth, lastMonth, unit, date, onDate }: { ...; unit?: LeaveUnitCalendar; date: string; onDate(date: string): void })`：月份列（‹ 月份 ›，`/leave?month=`）、月曆（上班人數／單位人數、最多 4 條時間軸，自己的第一條且 `own`）、圖例「我的班」「同事的班」、`RosterDateDetails`（`ownId`）。沒有 `unit` 時顯示空狀態「目前沒有可顯示的單位班表。」。

- [ ] **Step 1：實作上述檔案**；`RosterDateDetails` 不帶 `ownId` 時畫面與現在相同。
- [ ] **Step 2：`npx.cmd tsc --noEmit -p .`** 通過。

### Task 4: 頁面與請假表單

**Files:**
- Modify: `web/app/leave/page.tsx`
- Modify: `web/components/leave-requests.tsx`
- Modify: `web/components/leave-requests.module.css`
- Modify: `web/lib/leave-request.ts`、`web/lib/leave-request.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `leaveDays`，Task 2 的函式，Task 3 的 `readLeaveUnitCalendar`、`LeaveCalendar`。
- Produces: `initialLeaveValues(startDays, allDays, { date?, previous? }): { startDate, start, endDate, end }`（`web/lib/leave-times.ts`），供表單初始化。

- [ ] **Step 1：寫 `initialLeaveValues` 測試**：帶入的日子在選項中時為整班；原申請的開始在選項中時保留原時間；原申請的日期不在選項中時四個值皆為 `null`。
- [ ] **Step 2：實作**頁面：`leaves`、`leaveRoute`、`readLeaveUnitCalendar` 並行讀取；重新送出時以案件所在月份讀 `leaves`。
- [ ] **Step 3：實作**一列摘要（特休餘額、`M 月請假`、新增申請）、待我確認、行事曆、我的申請；拿掉月份標題、簽核中、`AnnualNote`、`LeaveArt`、`MonthLink`。
- [ ] **Step 4：實作**表單：開始日期、開始時間、結束日期、結束時間四個 UI SDK Select；連動依 spec 第 6 節；特休提示保留「可再申請」與「簽核中」。
- [ ] **Step 5：`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build`** 通過。
- [ ] **Step 6：本機瀏覽器**：一般與主管身分各一次（行事曆、切月、點日期、整班、部分時段、跨天、補申請）；320 px、200% 文字、鍵盤、減少動態。
- [ ] **Step 7：更新** `docs/development-requirements.md` §3.3、§2.5，Commit。

### Task 5: 上線

- [ ] **Step 1**：確認正式環境 `hr.leave_request_request` 的 md5 與本機套用前一致。
- [ ] **Step 2**：推送 `main`，確認 Vercel Production READY。
- [ ] **Step 3**：Supabase `apply_migration`，寫入 journal，比對 md5 與本機一致。
- [ ] **Step 4**：以正式網址確認頁面可開啟、`leaveDays` 有值，交付驗收。
