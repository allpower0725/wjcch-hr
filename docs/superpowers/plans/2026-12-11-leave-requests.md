# 請假（請假/調班第一步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 員工在新的「請假/調班」頁以小時（0.5 小時為單位）申請七種假別，特休依年資週年發放並檢查餘額；申請走班表的逐級簽核，核准後「我的打卡紀錄」扣除請假時段；「主管簽核」新增「請假/調班」分頁；「員工資料維護」可設定特休起始餘額。

**Architecture:** 一支 migration 在共用簽核案件上加入 `leave` 類型，新增請假內容表與特休起始餘額表，以 `tstzmultirange` 計算請假與班次時段的交集；特休發放即時計算、不排程。網頁沿用補打卡的模式：`SECURITY DEFINER` 入口以登入雜湊判定員工，身分切換改走 `hr.admin_identity_switch_request`；伺服器頁讀資料，互動元件以 `POST /api/...` 寫入後 `router.refresh()`。第二步（調班與代班人）另立計畫。

**Tech Stack:** PostgreSQL（schema `hr`，multirange）、pytest + psycopg、Next.js 16、React 19、UI SDK（`select`、`date-input`、`time-input`、`number-input`、`dialog`、`field`、`textarea`、`button`）、node:test

**Spec:** `docs/superpowers/specs/2026-12-11-leave-and-shift-swap-design.md`（本計畫涵蓋第 5–6 節的請假與特休、第 7 節的簽核、第 8 節、第 9 節的請假部分、第 10–14 節的第一步；第 5 節的代班人、調班與第二步 migration 不在本計畫）

## Global Constraints

- 只異動 schema `hr`；先 `wjcch_db_test`，驗證後套用 Supabase `tbulauezaixdjzdcqsem`，並以 `db_owner` 寫入 `db_migrations.hr`。套用後逐一比對新函式與被取代函式的 `md5(pg_get_functiondef(...))` 與本機一致；`apply_migration` 會把 `E''` 字串中的 `\uXXXX` 轉成字元本身，比對不符時以函式自己的定義重建。
- migration `database/migrations/20261211200000_add_leave_requests.sql`（執行時若已有更晚的 migration，改用比最新者晚的時間戳），以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾。
- 被取代的函式一律複製目前最新的定義再修改：`hr.approval_case_request`（`20261211090000_add_profile_changes.sql`）、`hr.attendance_shifts`、`hr.punch_correction_state`、`hr.punch_correction_request`、`hr.admin_identity_switch_request`（`20261210220000_add_punch_corrections.sql`）、`hr.employee_maintenance_record`（`20261209110000_remove_zk_number_from_employee_maintenance.sql`）。開工與套用正式環境前都以 `grep -l "FUNCTION hr.<名稱>(" database/migrations/*.sql | tail -1` 確認沒有更新的版本。
- 假別鍵與名稱：`personal` 事假、`sick` 病假、`marriage` 婚假、`funeral` 喪假、`maternity` 產假、`official` 公假、`annual` 特休，依此順序顯示。
- 時間以台北時間計。請假開始、結束以半小時為一格（分鐘 00 或 30），或等於受影響班次本身某段的開始或結束；時數只計與已生效上班班次各段的交集，至少 30 分鐘。
- 請假期間（開始日到結束前一分鐘所在日）的每一天都要有已生效班表。
- 期限：開始日 ≥ 今天 − 7 天；開始時間早於現在即為補申請，補申請原因必填 1–200 字；不是補申請時不保存補申請原因。請假說明選填，最多 200 字。退回、駁回原因 1–500 字。
- 特休：1 天 = 480 分鐘；發放於到職日 + 6 個月（3 天）、+ N 年（N=1：7、N=2：10、N=3–4：14、N=5–9：15、N≥10：min(15 + N − 9, 30)），日期以 PostgreSQL `date + interval` 計算（2/29、31 日自動落在月底）；離職日之後不發放；沒有到職日不發放。
- 特休餘額 = 起始餘額 + 發放日晚於起始餘額設定時間所在日期、且不晚於今天的發放 − 設定時間之後核准生效（`closed_at`）的特休時數；可用 = 餘額 − 簽核中的特休時數；未設定起始餘額不能請特休。
- 狀態文字：簽核中、已核准、已退回、已駁回、已取回。
- 錯誤沿用 `{ status, error }`：401 未登入、403 權限、404 找不到、409 狀態已變、422 輸入有誤、503 暫時無法處理。
- 說明只放 placeholder，必填以星號標示，輸入時即時檢查；不加「（必填）」，不疊標題。
- 按鈕顏色：新增申請、送出申請、核准、修改後重新送出為藍色；上個月、下個月、查看、取消、取回、退回為灰藍；駁回為紅色。
- 介面依 AGENTS.md：先查 Modern Web Guidance、使用 UI SDK、行動優先、視覺比照全院行事曆、動效用 GSAP 並支援減少動態效果。
- 共用檔案（`web/lib/features.ts`、`web/components/portal.tsx`、`web/components/feature-icons.ts`、`web/app/approvals/page.tsx`、`web/components/approval-type-tabs.tsx`、`web/lib/attendance.ts`、`web/components/attendance-view.tsx`、`web/components/employee-maintenance.tsx`、`web/lib/employee-maintenance.ts`、文件）可能有其他工作階段的修改；提交時只暫存本計畫的區塊，不 stash、不切分支。

## Review Focus

- 請假跨午夜的大夜班（22:00–次日 06:00）只請 00:00–06:00：時數 360 分鐘歸到前一天的班次，打卡判定的下班改以 00:00 判定。
- 同一班先核准上午、再申請下午（簽核中）：判定只扣已核准的上午，班次不算整班請假；下午核准後才變整班。
- 特休申請送出後，人事把起始餘額調低：最後一關核准得到 409，案件維持簽核中，不會出現負餘額。
- 補申請的邊界：開始日剛好是今天 − 7 天可送出、− 8 天不行；今天稍後開始的請假不需補申請原因，一小時前開始的就需要。
- 請假期間延伸到下個月而下個月班表尚未生效：得到 422「請假期間有尚未生效的班表。」，不是 500。
- 身分切換在申請途中失效：送出得到 409「驗收身分已變更」，不以管理者本人身分建立案件。

---

### Task 1: 請假資料表、特休計算與請假時數

**Files:**
- Create: `database/migrations/20261211200000_add_leave_requests.sql`（本任務寫入資料表與計算函式，後續任務續寫同一檔）
- Create: `database/tests/test_leave_requests.py`

**Interfaces:**
- Consumes: `test_punch_corrections.Org`、`test_my_attendance.Ward`／`at`、`test_employee_maintenance.isolated_db`；既有 `hr.roster_day_segments(roster_day)`。
- Produces:
  - `hr.approval_case` 類型限制改為 `case_type IN ('punch_correction', 'profile_change', 'leave')`。
  - 表的時間限制只檢查整分鐘與時數大於 0（spec 第 14 節寫半小時對齊與 30 的倍數），半小時規則改在 `leaveSubmit` 檢查，才能容納第 5 節「班次本身的上下班時間也可以選」。
  - `hr.leave_request(case_id bigint PK → approval_case, employee_id integer → employee, leave_type text CHECK 七個鍵, starts_at timestamptz, ends_at timestamptz, minutes integer CHECK > 0, shifts jsonb CHECK jsonb_typeof = 'array', reason text CHECK 1–200, late_reason text CHECK 1–200, substitute_employee_id integer → employee CHECK IS NULL)`；`ends_at > starts_at`；兩個時間都是整分鐘；索引 `(employee_id, starts_at)`；RLS。
  - `hr.annual_leave_opening(employee_id integer PK → employee, minutes integer CHECK ≥ 0 AND % 30 = 0, set_at timestamptz NOT NULL DEFAULT statement_timestamp(), set_by integer NOT NULL → employee)`；RLS。
  - `hr.annual_leave_grants(p_employee integer, p_after date, p_until date) RETURNS TABLE(granted_on date, minutes integer)`：發放日晚於 `p_after` 且不晚於 `p_until`（及離職日）。
  - `hr.annual_leave_balance(p_employee integer) RETURNS jsonb`：`{set, openingMinutes, setAt, balanceMinutes, pendingMinutes, availableMinutes, nextGrant: {date, minutes} | null, hireDate}`；未設定時 `set=false`，`openingMinutes`、`setAt`、`balanceMinutes`、`availableMinutes` 為 null。
  - `hr.leave_quote(p_employee integer, p_starts timestamptz, p_ends timestamptz) RETURNS jsonb`：`{minutes, shifts: [{date, code, name, start, end, minutes, whole}], missingDates: [date]}`。班次取每個日期最新的已生效版本（同 `hr.attendance_shifts` 的 `roster` CTE），掃描開始日前一天到結束日，以班次各段的 `tstzmultirange` 與 `tstzmultirange(tstzrange(p_starts, p_ends))` 的交集計算分鐘；`whole` 為各段全被涵蓋；`shifts` 只列交集大於 0 的上班班次；`missingDates` 為期間內沒有已生效班表的日期。

- [ ] **Step 1: 寫失敗的測試**
  - `test_annual_leave_grants_follow_seniority`：到職 2020-03-15 到 2026-12-11 → `(2020-09-15, 1440)`、`(2021-03-15, 3360)`、`(2022-03-15, 4800)`、`(2023-03-15, 6720)`、`(2024-03-15, 6720)`、`(2025-03-15, 7200)`、`(2026-03-15, 7200)`；到職 2001-01-10 → 2025-01-10 為 `14400`（30 天）、2026-01-10 仍為 `14400`；到職 2024-02-29 → `(2024-08-29, 1440)`、`(2025-02-28, 3360)`；到職 2025-08-31 → `(2026-02-28, 1440)`；沒有到職日 → 空；離職日 2023-01-01 → 不含其後的發放。
  - `test_annual_leave_balance_counts_from_the_opening`：未設定 → `set` 為 false；設定 960 分鐘後，模擬一次設定時間之後的發放 → 餘額加上該次發放；一件設定後核准的特休 240 分鐘 → 餘額減 240；一件簽核中的特休 120 分鐘 → `pendingMinutes` 120、`availableMinutes` 再減 120；重設起始餘額為 480 → 餘額回到 480 加上新設定時間之後的發放。
  - `test_leave_quote_counts_work_time_only`：08:00–12:00、13:00–17:00 的班，請 08:00–17:00 → 480 且 `whole`；10:00–12:00 → 120、不 `whole`；12:00–13:00 → 0、`shifts` 為空；22:00–次日 06:00 的班請次日 00:00–06:00 → 360，歸在前一天；跨一個休假日的兩天請假 → 休假日不出現在 `shifts`；期間內沒有已生效班表的日期 → 列在 `missingDates`。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：在 migration 寫入限制變更、兩張表、索引、RLS 與三個函式。
- [ ] **Step 4**：把 migration 套用到 `wjcch_db_test` 後 `.\scripts\hr-db.ps1 verify`，新測試與既有測試全數通過。

### Task 2: 請假申請、簽核與身分切換

**Files:**
- Modify: `database/migrations/20261211200000_add_leave_requests.sql`
- Modify: `database/tests/test_leave_requests.py`

**Interfaces:**
- Consumes: Task 1 的資料表與函式；既有 `hr.approval_case_open`、`hr.approval_case_review`、`hr.approval_case_view`、`hr.approval_personal_route`。
- Produces:
  - `hr.leave_request_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb`，動作：
    - `leaves {month, date?}` → `{month, today, firstMonth, lastMonth, annual, monthMinutes, applications[], prefill?}`。可查月份為本月往前 12 個月到本人已生效班表的最後一個月（至少本月）。`annual` 為 `hr.annual_leave_balance`。`monthMinutes` 為該月已核准請假的分鐘。`applications` 依開始時間落在該月：`{caseId, type, startsAt, endsAt, minutes, status, assignee, submittedAt, late}`，新到舊。`date` 有值時 `prefill` 為 `{date, start, end}`（該日上班班次第一段開始到最後一段結束），不能請假時為 `{date, problem}`。
    - `leaveQuote {startsAt, endsAt}` → `hr.leave_quote` 結果加上 `late`。
    - `leaveRoute {}` → `{steps[], blockReason}`（同補打卡的 `correctionRoute`）。
    - `leaveSubmit {type, startsAt, endsAt, reason?, lateReason?, previousCaseId?}` → `{caseId}`；時間格式 `YYYY-MM-DDTHH:MM`（台北時間）。先取 `pg_advisory_xact_lock(7101, p_actor)`（與補打卡同一把鎖，讓請假與補打卡的互斥不會同時通過），依序檢查並回覆：假別 → 422「請選擇假別。」；時間格式或不在半小時、班次邊界上 → 422「請以半小時為單位選擇時間。」；結束不晚於開始 → 422「結束時間要晚於開始時間。」；`missingDates` 非空 → 422「請假期間有尚未生效的班表。」；開始日早於今天 − 7 → 422「只能補申請 7 天內的請假。」；分鐘為 0 → 422「這段時間沒有需要請假的上班時段。」；分鐘 < 30 → 422「請假時數至少 0.5 小時。」；說明超過 200 字 → 422「請假說明最多 200 字。」；補申請缺原因或超過 200 字 → 422「請填寫補申請原因，最多 200 字。」；和本人簽核中或已核准的請假時段重疊 → 409「這段時間已有請假申請。」；整班請假的班次在該日有簽核中或已核准的補打卡 → 422「這班已申請補打卡，不能整班請假。」；特休未設定起始餘額 → 422「尚未設定特休起始餘額，請洽人事。」；特休可用分鐘不足 → 422「特休餘額不足。」；`previousCaseId` 不是本人已退回且尚未重新送出的請假 → 422「找不到可重新送出的退回案件。」。通過後 `approval_case_open(p_actor, 'leave', previous, p_switch)` 並寫入 `hr.leave_request`（`shifts` 為 quote 的班次快照）。
    - `leaveWithdraw {caseId}` → 本人的請假才交給 `approval_case_review(..., 'withdraw', ...)`，否則 404「找不到這件請假申請。」。
    - `leaveCase {caseId}` → `hr.leave_request_detail`；不可查看時 404。
    - 其他 → 400「請檢查請假操作。」；格式轉換錯誤 → 422「請假資料格式有誤。」。
  - `hr.my_leave_requests(p_login bytea, p_request jsonb) RETURNS jsonb`：`SECURITY DEFINER`；`hr.line_login_identity` 找不到員工時 401，否則以 `p_switch = NULL` 呼叫上一個函式。
  - `hr.leave_request_card(p_case bigint) RETURNS jsonb`：`{caseId, applicant, employeeNo, unit, type, startsAt, endsAt, minutes, late, submittedAt, closedAt, status, blockReason}`（待處理原因同 `hr.punch_correction_card`）。
  - `hr.leave_request_detail(p_actor integer, p_case bigint) RETURNS jsonb`：`hr.approval_case_view` 加上 `leave: {type, startsAt, endsAt, minutes, shifts, reason, lateReason, annual}`；`annual` 只在特休時有值，為申請人目前的 `hr.annual_leave_balance` 加上 `afterMinutes`（核准後的餘額，簽核中時為餘額 − 本件）。
  - 取代 `hr.approval_case_request`：`approvalInbox` 接受 `type = 'leave'` 並用 `hr.leave_request_card`；`approvalCase` 遇 `leave` 用 `hr.leave_request_detail`（404「找不到這件請假申請。」）；`approvalReview` 遇 `leave` 時核准後若生效且為特休，`hr.annual_leave_balance(申請人)->>'balanceMinutes'` 小於 0 就以 `RAISE EXCEPTION USING ERRCODE = 'P7103'` 回滾並回覆 409「特休餘額不足，請退回申請人。」。補打卡與個人資料的行為不變。
  - 取代 `hr.admin_identity_switch_request`：`leaves`、`leaveQuote`、`leaveRoute`、`leaveCase` 以驗收對象呼叫 `hr.leave_request_request(..., NULL)`；`leaveSubmit`、`leaveWithdraw` 列入寫入動作，檢查 `switchId` 後以切換紀錄呼叫。其餘不變。
  - 權限：新表與內部函式照補打卡的 `DO $permissions$` 撤銷；`hr_web_pilot` 存在時只授予 `hr.my_leave_requests(bytea, jsonb)` 的 EXECUTE。

- [ ] **Step 1: 寫失敗的測試**
  - `test_submit_checks_the_rules`：依上列順序各一個失敗案例，回覆的狀態與文字與上列相同；免打卡員工送出 → 成功；開始日恰為今天 − 7 且附補申請原因 → 成功；今天稍晚開始且送了補申請原因 → 成功且 `late_reason` 為 NULL；一小時前開始、沒有補申請原因 → 422。
  - `test_leave_period_into_a_month_without_an_effective_roster`：請假延伸到沒有已生效班表的下個月 → 422「請假期間有尚未生效的班表。」。
  - `test_annual_leave_needs_the_balance`：未設定起始餘額 → 422；起始 480：送出 480 成功，再送 30 → 422「特休餘額不足。」；取回第一件後再送 30 → 成功。
  - `test_whole_shift_leave_skips_shifts_with_corrections`：該日有簽核中的補打卡 → 整班請假 422、部分時段成功。
  - `test_leave_follows_the_route`（`Org`）：一般員工的關卡與補打卡相同；依序核准到生效 → `status` 為 `approved`、紀錄含 `effective`；退回後以 `previousCaseId` 送出 → 新案件指向前案；部級主管在單位主管核准前 `leaveCase` 為 404。
  - `test_final_approval_rechecks_the_annual_balance`：特休送出後把起始餘額重設為 0 → 最後一關核准 409「特休餘額不足，請退回申請人。」，案件仍為 `submitted`，沒有新增 `approve` 紀錄。
  - `test_inbox_lists_leave_cases`：單位主管的 `approvalInbox {type: 'leave'}` 的 `waiting` 有該件，卡片欄位齊全；補打卡與個人資料的收件匣不受影響。
  - `test_my_leave_requests_follows_the_sign_in`：無效登入 → 401；有效登入等同以該員工呼叫。
  - `test_identity_switch_reaches_leave`：切換後 `leaveSubmit` 成功且案件與 `submit` 紀錄帶切換編號；切換結束後再送 → 409「驗收身分已結束，請切回本人。」或「驗收身分已變更，請重新載入再操作。」（依 `switchId` 是否相符）。
- [ ] **Step 2**：執行確認 FAIL。
- [ ] **Step 3**：實作上列函式與權限。
- [ ] **Step 4**：重新套用測試庫並執行，全數通過（含補打卡、個人資料、身分切換的既有測試）。

### Task 3: 出勤判定納入請假、補打卡互斥

**Files:**
- Modify: `database/migrations/20261211200000_add_leave_requests.sql`
- Modify: `database/tests/test_leave_requests.py`

**Interfaces:**
- Consumes: Task 1、2。
- Produces:
  - 取代 `hr.attendance_shifts`：每個上班班次加上 `leave`：`{approved?: {minutes, whole, types: [假別鍵]}, pending?: {caseIds: [text], whole}}`（沒有就省略）。已核准請假的時段以 `tstzmultirange` 從班次各段扣除：剩下為空 → 整班請假，班次不含 `in`／`out`，該班範圍內的打卡角色一律 `extra`；不為空 → 以剩下時段的最早開始與最晚結束取代原本的開始、結束來判定上下班的狀態與分鐘（打卡歸屬的範圍與 `phase` 仍用原本的班次時間）。簽核中的請假只標示，不影響判定。退回、駁回、取回的請假不出現。
  - 取代 `hr.punch_correction_state`：`leave.approved.whole` 或 `leave.pending.whole` 為 true 的班次不列入可補打卡。
  - 取代 `hr.punch_correction_request`：`correctionSubmit` 在 `punch_correction_state` 找不到該日時，若該日班次為整班請假，回覆 422「這班已請假，不需補打卡。」，否則照原本的訊息；其餘不變。

- [ ] **Step 1: 寫失敗的測試**
  - `test_attendance_counts_approved_leave`：08:00–12:00、13:00–17:00 的班：
    - 整天核准 → `leave.approved.whole` 為 true、沒有 `in`／`out`，當天打卡皆為 `extra`。
    - 核准 08:00–10:00、10:05 打卡 → 上班 `late` 5 分鐘。
    - 核准 15:00–17:00、15:00 打下班 → 下班 `ok`。
    - 核准 08:00–12:00、13:10 打卡 → 上班以 13:00 判定為 `late` 10 分鐘。
    - 核准 10:00–11:00 → 上下班判定與沒有請假時相同。
    - 簽核中 08:00–17:00 → `leave.pending.caseIds` 有該件、判定不變。
    - 退回的請假 → 沒有 `leave`。
  - `test_two_partial_leaves_on_one_shift`：核准 08:00–12:00 加簽核中 13:00–17:00 → 不是整班，上班以 13:00 判定；後者核准後 → 整班。
  - `test_overnight_leave_moves_the_clock_out`：22:00–次日 06:00 的班核准次日 00:00–06:00，23:59 打卡 → 下班以 00:00 判定為 `early` 1 分鐘。
  - `test_corrections_skip_whole_shift_leave`：遲到的班整班請假簽核中 → `corrections` 不列出該班；`correctionSubmit` → 422「這班已請假，不需補打卡。」；只請部分時段 → 仍可申請補打卡。
- [ ] **Step 2**：執行確認 FAIL。
- [ ] **Step 3**：實作三個取代函式。
- [ ] **Step 4**：重新套用測試庫並執行，全數通過（含 `test_my_attendance.py`、`test_punch_corrections.py`）。

### Task 4: 請假/調班頁

**Files:**
- Create: `web/lib/leave-request.ts`、`web/lib/leave-request.test.ts`、`web/lib/leave-request-db.ts`
- Create: `web/app/api/leave/route.ts`、`web/app/leave/page.tsx`
- Create: `web/components/leave-requests.tsx`、`web/components/leave-requests.module.css`
- Modify: `web/lib/punch-correction-db.ts`（匯出 `caseRequest`，入口加上 `hr.my_leave_requests`，寫入動作加上 `leaveSubmit`、`leaveWithdraw`）
- Modify: `web/lib/features.ts`、`web/lib/features.test.ts`、`web/components/portal.tsx`、`web/components/feature-icons.ts`

**Interfaces:**
- Consumes: Task 2 的 `hr.my_leave_requests` 與身分切換動作；既有 `PortalLink`、`LoadingFeedback`、`useRosterIdentity`、`ApprovalSteps`／`ApprovalEvents`（補打卡明細用的元件）、`EmptyDayArt`。
- Produces（`web/lib/leave-request.ts`）：
  - `leaveTypes`（Global Constraints 的七項，`{ key, label }`）與 `type LeaveType`。
  - `formatLeaveHours(minutes: number): string`：`480` → `"8 小時"`、`210` → `"3.5 小時"`、`0` → `"0 小時"`。
  - 型別 `AnnualLeaveBalance`、`LeaveShift`、`LeaveQuote`、`LeaveApplication`、`MyLeaves`、`LeaveCase`、`LeaveFailure`，欄位同 Task 2 的回傳。
  - `type LeaveRequest = { action: "leaveSubmit"; type: LeaveType; startsAt: string; endsAt: string; reason?: string; lateReason?: string; previousCaseId?: string } | { action: "leaveWithdraw"; caseId: string } | { action: "leaveQuote"; startsAt: string; endsAt: string }`；`parseLeavePost(value: unknown): LeaveRequest | null`：鍵必須完全相符、時間為 `YYYY-MM-DDTHH:MM`、案件編號 1–18 位數字、文字 trim 後最多 200 字（空字串視為未填）。
  - `leaveProblems(form: { type: string; startsAt: string; endsAt: string; reason: string; lateReason: string }, now: Date, today: string): Partial<Record<"type" | "startsAt" | "endsAt" | "reason" | "lateReason", string>>`：「請選擇假別。」、「請以半小時為單位選擇時間。」、「結束時間要晚於開始時間。」、「只能補申請 7 天內的請假。」、「請假說明最多 200 字。」、補申請時「請填寫補申請原因。」或「補申請原因最多 200 字。」。
  - `isLateLeave(startsAt: string, now: Date): boolean`。
- Produces（其他）：`leaveRequests<T>(mode, request, switchId?)`；`POST /api/leave`（同補打卡路由：來源 403「無法從這個來源處理請假。」、格式 415「請假資料格式有誤。」、`parseLeavePost` 失敗 400「請檢查請假資料。」、例外 503「無法確認請假是否已處理，請重新載入查看後再試。」；`leaveQuote` 不經 `rosterSwitchWriteScope`）；`leaveFeature = { slug: "leave", title: "請假/調班", description: "申請請假、查看特休餘額與簽核進度", icon: "calendar-minus", group: "personal" }`，個人服務排在補打卡之後。
- 頁面（`/leave`，依 spec 第 9 節，第一步不顯示「待我確認」與「調班」選項、沒有代班人欄位）：`isRosterMode` 開放；`?month=`、`?date=`、`?case=` 驗證後讀取；`?date=` 有 `prefill` 時直接開啟新增申請對話框並帶入時段，`problem` 時以提示顯示原因。摘要顯示特休餘額、簽核中、下次發放與本月請假時數；未設定起始餘額時顯示「尚未設定特休起始餘額，請洽人事」。對話框欄位：假別（`Select`）、開始與結束（`DateInput` + `TimeInput`，30 分鐘一格）、受影響班次與時數（呼叫 `leaveQuote`，輸入停止 300 毫秒後更新）、特休可用時數（選特休時）、請假說明、補申請原因（補申請時才出現，星號）、簽核路徑預覽（`leaveRoute` 由頁面伺服器先讀）。送出或取回後在對話框顯示結果與「完成」，關閉後才重新整理（同補打卡）。案件明細照補打卡明細的四塊：摘要與動作、申請內容（含受影響班次）、簽核關卡、處理紀錄。

- [ ] **Step 1: 寫失敗的測試**（`web/lib/leave-request.test.ts`、`web/lib/features.test.ts`）
  - `formatLeaveHours` 的三個值。
  - `parseLeavePost`：多一個鍵 → null；時間 `2026-12-11 08:00` → null；`reason` 為 201 字 → null；`reason` 為 `"  "` → 解析後沒有 `reason`；合法的三種動作 → 原樣（文字已 trim）。
  - `leaveProblems`：沒選假別、08:15、結束等於開始、開始日為今天 − 8、說明 201 字、補申請沒填原因，各回對應訊息；今天 − 7 且填了原因 → `{}`。
  - `isLateLeave`：開始早於 `now` 一分鐘 → true；晚一分鐘 → false。
  - `features.test.ts`：`/leave` 在個人服務、排在補打卡之後，圖示 `calendar-minus`。
- [ ] **Step 2**：`cd web; npm.cmd test`，預期新測試 FAIL。
- [ ] **Step 3**：實作 `lib/leave-request.ts`、DB 模組、API 路由、頁面與元件、首頁卡片。
- [ ] **Step 4**：`npm.cmd test` 與 `npx.cmd tsc --noEmit -p .` 通過。
- [ ] **Step 5**：本機 `web-line-test` 以合成身分檢查：清單、對話框的即時檢查與時數預覽、補申請原因出現的時機、320 CSS px 與 200% 文字放大不溢出、鍵盤操作、LINE 內開頁面、減少動態效果；記錄使用的 Modern Web Guidance 指引。

### Task 5: 員工資料維護的特休

**Files:**
- Modify: `database/migrations/20261211200000_add_leave_requests.sql`
- Modify: `database/tests/test_leave_requests.py`
- Modify: `web/lib/employee-maintenance.ts`、`web/lib/employee-maintenance.test.ts`、`web/lib/employee-maintenance-db.ts`、`web/components/employee-maintenance.tsx`（與其 CSS module）
- Create: `web/app/api/employees/annual-leave/route.ts`

**Interfaces:**
- Consumes: Task 1 的 `hr.annual_leave_balance`；Task 4 的 `formatLeaveHours`、`AnnualLeaveBalance`。
- Produces:
  - 取代 `hr.employee_maintenance_record`：加上 `'annualLeave', hr.annual_leave_balance(e.employee_id)`，其餘不變。
  - `hr.employee_annual_leave_save(p_login bytea, p_request jsonb) RETURNS jsonb`：`SECURITY DEFINER`，請求 `{employeeId, minutes, note?}`，依實際登入（不隨身分切換）。檢查：401「請重新登入。」；沒有 `employee_maintenance` 功能權限 → 403「沒有使用「員工資料維護」的權限。」；不在範圍 → 404「找不到這位員工，請重新載入。」；非系統管理者設定自己 → 403「不能設定自己的特休起始餘額。」；`minutes` 不是 0–144000 之間 30 的倍數 → 422「請輸入 0 到 2400 小時、以 0.5 小時為單位的時數。」；備註超過 200 字 → 422「備註最多 200 字。」。通過後 upsert `hr.annual_leave_opening`（`set_at` 為現在、`set_by` 為操作者），`set_config('hr.employee_actor', 操作者, true)` 後以 `hr.employee_change_add(員工, 'updated', [{field: 'annualLeaveOpening', before, after, note?}])` 記錄（前後值為「12 小時」格式，未設定過為 null），回傳 `{employee: hr.employee_maintenance_record(員工)}`。
  - 權限：撤銷同 Task 2；`hr_web_pilot` 存在時授予 EXECUTE。
  - 網頁：員工明細新增「特休」區，顯示起始餘額與設定時間、目前餘額、簽核中、下次發放；沒有到職日時提示「未設定到職日，無法發放特休」；可編輯該員工的使用者看到「設定起始餘額」按鈕，開啟特休區自己的對話框（spec 第 12 節寫在員工表單設定；分開設定可不改動員工表單的儲存函式，儲存與取消按鈕照員工表單）（`NumberInput` 0.5 一格、備註 `Textarea`），儲存後更新明細。異動紀錄的欄位名稱「特休起始餘額」，有備註時顯示於該筆變更下。

- [ ] **Step 1: 寫失敗的測試**
  - `test_employee_annual_leave_save`（DB）：範圍外 → 404；單位主管設定自己 → 403；系統管理者設定自己 → 成功；135 分鐘 → 422；第一次設定 → 異動紀錄 `{field: 'annualLeaveOpening', before: null, after: '16 小時', note}` 且操作者為登入者；再設定 → `before` 為「16 小時」，`annual_leave_opening.set_at` 更新；`employee_maintenance_detail` 回傳 `annualLeave`。
  - `employee-maintenance.test.ts`：歷程欄位 `annualLeaveOpening` 的名稱為「特休起始餘額」。
- [ ] **Step 2**：執行 DB 與網頁測試確認 FAIL。
- [ ] **Step 3**：實作函式、API 路由（同員工儲存路由的來源與格式檢查）、明細區與對話框。
- [ ] **Step 4**：重新套用測試庫，`.\scripts\hr-db.ps1 verify`、`npm.cmd test`、`npx.cmd tsc --noEmit -p .` 全數通過。

### Task 6: 主管簽核的請假/調班分頁與打卡紀錄調整

**Files:**
- Create: `web/components/leave-approvals.tsx`
- Modify: `web/app/approvals/page.tsx`、`web/components/approval-type-tabs.tsx`
- Modify: `web/lib/attendance.ts`、`web/lib/attendance.test.ts`、`web/components/attendance-view.tsx`（與其 CSS module）

**Interfaces:**
- Consumes: Task 2 的收件匣與明細；Task 3 的 `leave`；Task 4 的型別與 `formatLeaveHours`、`leaveTypes`。
- Produces:
  - `ApprovalTypeTabs` 加上 `{ key: "leave", label: "請假/調班", href: "/approvals?type=leave", Icon: CalendarMinus }`，排在補打卡與個人資料之間；`ApprovalType` 隨之增加。
  - `/approvals`：`type` 接受 `leave`；`?type=leave&case=` 以 `approvalCase` 讀取並確認 `type === "leave"`；預設分頁順序為班表、補打卡、請假/調班、個人資料；班表分頁的件數一併讀取請假的待簽數。
  - `LeaveApprovals({ inbox })` 與 `LeaveReviewCase({ detail })`：照 `correction-approvals.tsx` 的結構，卡片顯示申請人、單位、假別、時段、時數、補申請標示；明細顯示 spec 第 10 節的內容，核准、退回、駁回用 `ApprovalActions`（`endpoint: "/api/approvals"`、`noun: "請假簽核"`）。
  - `web/lib/attendance.ts`：
    - `AttendanceShift` 加上 `leave?: { approved?: { minutes: number; whole: boolean; types: LeaveType[] }; pending?: { caseIds: string[]; whole: boolean } }`。
    - `AttendanceAction` 改為 `"correction" | "leave"`。
    - `dayActions(...).leave`：沒有班表 →「這天沒有已生效的班表。」、休假 →「這天是休假，不需請假。」、日期早於今天 − 7 →「只能補申請 7 天內的請假。」，否則 null。
    - `dayActions(...).correction`：整班已請假（已核准或簽核中）→「這班已請假，不需補打卡。」，排在班次時段檢查之後、期間檢查之前。
    - `daySummary`：整班請假為「{班名}，請假（{假別}）{時數}」；部分請假在原本文字後加「，請假 {時數}」。
    - `dayIssues`：整班請假沒有問題。
    - `summarize` 回傳 `{ shifts, late, early, missing, leaveMinutes }`，整班請假不計入 `shifts`。
    - `dayMarks` 讓整班請假以 `leave` 標示，圖例「請假」。
  - `attendance-view.tsx`：申請按鈕改為「補打卡」「請假/調班」（`CalendarMinus`），後者可用時連到 `/leave?date=該日`，移除「開發中」提示；當日明細列出請假時段與「請假簽核中」；月統計加上請假時數。

- [ ] **Step 1: 寫失敗的測試**（`web/lib/attendance.test.ts`）
  - `dayActions`：沒有班表、休假、今天 − 8、今天 − 7、明天各回對應結果；`leave.pending.whole` 的遲到班 → `correction` 為「這班已請假，不需補打卡。」；只有部分請假的遲到班 → `correction` 為 null。
  - `daySummary`：整班特休 480 分鐘 →「日班，請假（特休）8 小時」；部分請假 120 分鐘 → 結尾為「，請假 2 小時」。
  - `summarize`：一個整班請假、一個正常班 → `shifts` 1、`leaveMinutes` 480。
  - 既有的 `change` 斷言改為新的 `leave` 結果。
- [ ] **Step 2**：`npm.cmd test` 確認 FAIL。
- [ ] **Step 3**：實作上列變更。
- [ ] **Step 4**：`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build` 通過。
- [ ] **Step 5**：本機瀏覽器檢查主管簽核的四個分頁、請假案件明細、打卡紀錄的請假顯示與按鈕；320 CSS px、200% 文字放大；記錄 Modern Web Guidance 指引。

### Task 7: 文件、回復腳本、驗證與交付

**Files:**
- Create: `database/tools/rollback-leave-requests.sql`
- Modify: `docs/development-requirements.md`（§2.5 按鈕清單、§3.1 我的打卡紀錄、§3.3 臨時調班與請假、§3.5 主管簽核分頁、員工資料維護的特休）、`docs/approval-workflow.md`（個人申請加上請假）、`web/README.md`、`database/README.md`

- [ ] **Step 1**：更新文件，寫入本計畫實際做出的規則（假別、0.5 小時、期限、特休發放與餘額、出勤判定、分頁順序、按鈕）。
- [ ] **Step 2**：寫回復腳本：以 `psql -1` 執行，重建六個被取代函式在本 migration 之前的定義（從正式環境以 `pg_get_functiondef` 取得並確認與上一版 migration 相同），刪除新函式、`hr.leave_request`、`hr.annual_leave_opening`，刪除 `leave` 類型案件的處理紀錄、關卡與案件列，把類型限制改回 `('punch_correction', 'profile_change')`，刪除 journal 列。檔頭註明須先切回不含請假的網頁部署，且會刪除所有請假申請與起始餘額。
- [ ] **Step 3**：在 `wjcch_db_test` 重新套用 migration 後，執行回復腳本再重新套用一次，確認可往返；`.\scripts\hr-db.ps1 verify` 全數通過。
- [ ] **Step 4**：套用正式環境：確認被取代函式在正式環境的 md5 與本機套用前一致，`apply_migration`（名稱 `add_leave_requests`）後以 `db_owner` 寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`、checksum 為檔案 sha256）；比對新表欄位、限制、索引、RLS、函式 md5 與本機一致；確認 `hr_web_pilot` 只能 EXECUTE `hr.my_leave_requests` 與 `hr.employee_annual_leave_save`，`anon`、`authenticated` 沒有任何權限；未登入呼叫回 401。
- [ ] **Step 5**：只暫存本計畫的檔案與區塊，分資料庫、網頁、文件提交（英文主旨、結尾 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`），推送 `main`；確認 Vercel 部署 READY，線上 `/leave`、`/approvals?type=leave` 回應 200，未登入的 `POST /api/leave` 回 401、外部來源回 403。
- [ ] **Step 6**：交使用者驗收，回報實際套用的環境、異動、結果與未涵蓋的檢查；提醒人事在「員工資料維護」補上 6 位缺少的到職日並輸入特休起始餘額。
