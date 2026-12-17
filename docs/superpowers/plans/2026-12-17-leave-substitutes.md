# 請假逐班代班人（第 2 步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 請假的每個受影響班次可各自指定代班人（選填），每位代班人平行確認，全部同意後才送主管，核准時依每人每天的變更產生新的生效班表。

**Architecture:**
- 新表 `hr.leave_substitute` 一班一筆，取代 `hr.leave_request` 的單一代班人欄位；`hr.roster_case_changes` 由它組出變更，核准、工時與班表標示沿用既有流程。
- 確認關可以有多個（第 1～k 關），彼此平行；主管關排在後面，所有確認關同意前主管看不到。
- 請假試算回傳每一班的候選代班人與代班檢查，網頁在「受影響班次」逐班放下拉選單。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16、React 19、UI SDK（`select`、`dialog`、`button`）、GSAP、lucide、node:test

**Spec:** `docs/superpowers/specs/2026-12-17-leave-page-calendar-design.md`（第 3、4、8 節）；2026-12-17 使用者另確認「主管核准前都能取回」。

## Global Constraints

- 只異動 schema `hr`：先 `wjcch_db_test`，再 Supabase `tbulauezaixdjzdcqsem`，並以 `db_owner` 寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`，checksum 為檔案 sha256）。
- migration 以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾；被取代的函式複製最新版本再修改。新建或重建的函式撤銷 PUBLIC 與 `anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot` 的權限；新表開 RLS、不授權。
- 候選代班人：申請人所屬單位（`hr.employee.department_id` 相同）、在職、不是本人、那天在已生效班表上休假或未排（`kind = 'off'`）、那天沒有處理中的調班或代班、接下這班後和自己前後一天不重疊。今天以前的班不能指定。
- 代班人接到的班：整班請假的那天接整班；只請部分時段的那天，同一班別、只排請假的那段時間（`shiftTypeVersionId` 為空，時段另存）。
- 每位不同的代班人一關「確認」，依第一次代班的日期排序；同一人代多天只確認一次。任一位不同意，案件結束（`rejected`）。
- 申請人在主管核准前都能取回；代班人同意不擋取回。調班共用此規則。
- 代班人看不到假別、請假說明、補申請原因與特休；確認卡只列自己要接的那幾天。
- 介面文字為繁體中文；說明只放 placeholder，選填欄位不加星號；觸控目標至少 48 × 48 CSS px；最小字級 `1rem`。

## Review Focus

- 同一人代連續兩天，單獨看各天不重疊、合起來重疊（大夜接白班）：試算在兩班下都提示，送出被擋。→ Task 1 `test_one_substitute_on_neighbouring_days`。
- 頭尾部分時段：代班人那天只有請假那段時間，班別相同。→ Task 1 `test_partial_shift_cover`。
- 舊網頁仍送 `substituteId`（部署空窗）：回 409「頁面已更新，請重新整理後再試。」，不會悄悄忽略代班人。→ Task 1 `test_old_substitute_field_is_refused`。
- A 已同意、B 未回應：申請人仍能取回；主管核准後不能取回。→ Task 1 `test_withdraw_until_a_manager_approves`。
- 改了請假時間後，已選的代班人不再是那班的候選人：網頁不送出這個選擇。→ Task 3 `chosenCovers` 測試。

---

### Task 1: 資料庫

**Files:**
- Create: `database/migrations/20261217200000_add_leave_substitutes.sql`
- Create: `database/tools/rollback-leave-substitutes.sql`
- Modify: `database/tests/test_shift_swaps.py`、`database/tests/test_leave_requests.py`

**Interfaces:**
- Produces:
  - `hr.leave_substitute(case_id bigint → leave_request, work_date date, employee_id integer → employee, before_day jsonb, after_day jsonb, PRIMARY KEY (case_id, work_date))`，索引 `(employee_id, work_date)`。
  - `hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint, p_confirmers integer[] DEFAULT '{}')`。
  - `hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer, p_starts timestamptz, p_ends timestamptz) → {change, problem}`。
  - `leaveQuote` / `leaveSubmit` 收 `substitutes: [{date, employeeId}]`；試算的每一班（今天以後）多 `candidates: [{employeeId, name, unit}]`，另回 `substitutes: null | {changes, problems: [{date, problem}]}`。
  - `leave_request_detail` 的 `leave.substitutes: [{date, employeeId, name, unit, status, change}]`；`leaves` 與卡片的 `substitute` 為「A、B」。
  - `swapConfirm` / `swapDecline` 依本人的確認關處理；`swapPeople` 不再有 `purpose`。

- [ ] **Step 1:** 改寫測試：既有 `substituteId` 測試改用 `substitutes`，新增 `test_two_substitutes_confirm_in_parallel`、`test_one_decline_ends_the_case`、`test_partial_shift_cover`、`test_one_substitute_on_neighbouring_days`、`test_candidates_per_shift`、`test_withdraw_until_a_manager_approves`、`test_old_substitute_field_is_refused`、`test_substitute_sees_only_their_days`，以及核准寫入兩人班表與工時表。
- [ ] **Step 2:** 套用前執行，確認新測試失敗。
- [ ] **Step 3:** 寫 migration：建表與搬移既有資料（`substitute_days->1` 為 before、`->0` 為 after）、刪兩欄與限制、放寬 `approval_case_step_confirm_check`、重建上述函式並取代 `approval_case_review`、`approval_case_view`、`roster_case_busy`、`roster_case_changes`、`roster_workspace_draft`、`leave_request_request`、`leave_request_detail`、`leave_request_card`、`shift_swap_request`、撤銷權限。
- [ ] **Step 4:** 套用到 `wjcch_db_test`，跑 `test_shift_swaps.py`、`test_leave_requests.py` 全過，再跑完整 `verify`；確認 `pg_proc` 沒有函式再引用 `substitute_employee_id`。
- [ ] **Step 5:** 回復腳本：還原舊函式與欄位，只搬回「一件一位代班人且整班」的資料；處理中的案件有多位或部分時段時中止並說明。在測試庫複本上跑一次回復再重新套用。

### Task 2: 網頁資料型別與驗證

**Files:**
- Modify: `web/lib/leave-request.ts`、`web/lib/shift-swap.ts`、`web/lib/leave-request.test.ts`、`web/lib/shift-swap.test.ts`

**Interfaces:**
- Produces: `LeaveCover = { date: string; employeeId: number }`；`LeaveShift.candidates?: SwapPerson[]`；`CoverQuote = { changes: RosterChange[]; problems: { date: string; problem: string }[] }`；`LeaveSubstitute = { date; employeeId; name; unit: string | null; status: "waiting" | "confirmed" | "declined"; change: RosterChange }`；`withConfirmSteps(route, people: SwapPerson[])`（取代 `withConfirmStep`）。
- [ ] **Step 1:** 測試：`parseLeavePost` 接受 1～62 筆、日期不重複的 `substitutes`，拒絕 `substituteId`、重複日期、非整數 id；`swapPeople` 拒絕 `purpose`；`withConfirmSteps` 依序放多個確認關、主管關位置順延。
- [ ] **Step 2:** 實作後 `npm.cmd test` 全過。

### Task 3: 請假表單、案件明細與簽核

**Files:**
- Modify: `web/components/leave-requests.tsx`、`web/components/leave-requests.module.css`、`web/components/shift-swaps.tsx`、`web/components/leave-approvals.tsx`、`web/lib/leave-times.ts`（`chosenCovers`）與其測試

**Interfaces:**
- Consumes: Task 2 型別。
- Produces: `chosenCovers(shifts: LeaveShift[], picked: Record<string, SwapPerson>) → { date: string; person: SwapPerson }[]`：只留今天以後、仍在該班候選名單內的選擇，依日期排序。
- [ ] **Step 1:** `chosenCovers` 測試：時間改變後不在候選名單的選擇被丟掉；沒有候選名單的班（過去）不送。
- [ ] **Step 2:** 「受影響班次」每班一個「代班人」下拉選單（UI SDK Select、`presentation="auto"`，第一項「不指定」），該班的問題顯示在選單下方；「代班後的班表」列出所有變更；簽核路徑預覽放入確認關；送出文字「等 A、B 同意代班後再由主管簽核」。拿掉舊的代班人搜尋框。
- [ ] **Step 3:** 案件明細列出代班人與狀態（待確認／已同意／不同意）與變更；修改後重新送出帶回原本的代班人；主管簽核以 `substitutes.length` 判斷代班說明。
- [ ] **Step 4:** Modern Web Guidance 搜尋 select 與表單指引並核對；型別檢查、單元測試、`next build` 通過。

### Task 4: 驗證與上線

- [ ] **Step 1:** 本機瀏覽器：合成資料兩位同仁代兩天（其中一天部分時段）、各自同意、主管核准後班表標示「代班」與工時；一位不同意；A 同意後取回；320 px、200% 文字、鍵盤。
- [ ] **Step 2:** 文件：`docs/development-requirements.md` §3.3、`database/README.md`、`web/README.md`、設計文件第 3 節補上取回規則。
- [ ] **Step 3:** 正式庫：記下函式 md5 → `apply_migration`（含 journal）→ 比對 md5、表、欄位、權限 → 唯讀試算；再推送 `main`、確認 Vercel READY。
