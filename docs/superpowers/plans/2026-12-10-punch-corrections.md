# 補打卡 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 員工可針對有問題的班次申請補打卡，依班表的簽核規則逐級簽核，核准後「我的打卡紀錄」以補打卡時間重新判定；「主管簽核」新增補打卡分頁。

**Architecture:** 一支 migration 新增共用案件表（`approval_case`、`approval_case_step`、`approval_case_event`）與補打卡內容表，簽核邏輯寫成類型共用的函式，補打卡另有申請規則與出勤納入。網頁沿用既有模式：`SECURITY DEFINER` 入口以登入雜湊判定員工，身分切換時改走 `hr.admin_identity_switch_request`；頁面為伺服器元件讀資料，互動元件以 `POST /api/...` 寫入後 `router.refresh()`。

**Tech Stack:** PostgreSQL 17（schema `hr`）、pytest + psycopg、Next.js 16、React 19、UI SDK（`checkbox`、`time-input`、`dialog`、`field`、`textarea`、`button`）、node:test

**Spec:** `docs/superpowers/specs/2026-12-10-punch-correction-design.md`

## Global Constraints

- 只異動 schema `hr`；先 `wjcch_db_test`，驗證後套用 Supabase `tbulauezaixdjzdcqsem`，並寫入 `db_migrations.hr`。
- migration `database/migrations/20261210220000_add_punch_corrections.sql`，以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾。
- 申請期間：本月與上個月的班次（台北時間）。原因 1–200 字；退回、駁回原因 1–500 字。
- 可申請的一端：上班遲到在打卡紀錄顯示後即可（班次進行中也可以）；上班缺卡、下班早退或缺卡在班次結束 30 分鐘後且已同步。上下班可一起或分開申請，同一端點同時只能有一件簽核中；已核准補打卡的一端不能再申請。
- 上班時間 ∈ [開始 − 2 小時, 結束)；下班時間 ∈ (開始, 結束 + 4 小時]；上班早於下班；不晚於現在；以分鐘為單位。
- 狀態文字：簽核中、已核准、已退回、已駁回、已取回。
- 錯誤沿用 `{ status, error }`：401 未登入、403 權限、404 找不到、409 狀態已變、422 輸入有誤、503 暫時無法處理。
- 說明只放 placeholder，必填以星號標示，輸入時即時檢查；不加「（必填）」，不疊標題。
- 按鈕顏色：申請、送出申請、核准、修改後重新送出為藍色；上個月、下個月、查看、取消、取回、退回為灰藍；駁回為紅色。
- `web/lib/features.ts`、`web/components/portal.tsx` 可能有其他工作階段未提交的修改，提交時只暫存本計畫的區塊。

## Review Focus

- 同一人從 LINE 與瀏覽器同時送出同一端點的申請：只成立一件，另一邊得到 409；一邊申請上班、一邊申請下班則兩件都成立。
- 班次進行中申請上班遲到後，卡機晚同步帶進更早的打卡：申請照常簽核，核准後仍以補打卡時間判定，不重複計算。
- 跨午夜的班次（例如 22:00–次日 06:00）輸入下班 06:10：對應到次日，畫面顯示「次日 06:10」。
- 申請送出後主管的指派結束：案件停在該關並顯示待處理原因，任何人都不能越關核准。
- 核准後班表又異動、當天改為休假：補打卡不套用，打卡紀錄的統計不出現負數或重複。
- 身分切換在申請途中失效：送出得到 409「驗收身分已變更」，不以管理者本人身分建立案件。

---

### Task 1: 共用案件表與簽核函式

**Files:**
- Create: `database/migrations/20261210220000_add_punch_corrections.sql`（本任務寫入資料表與共用函式，後續任務續寫同一檔）
- Create: `database/tests/test_punch_corrections.py`

**Interfaces:**
- Produces:
  - 資料表 `hr.approval_case(case_id, case_type, employee_id, department_id, initiator_role, status, submitted_at, closed_at, block_reason, previous_case_id, switch_id)`；`case_type IN ('punch_correction')`；`status IN ('submitted','approved','returned','rejected','withdrawn')`；`(status='submitted') = (closed_at IS NULL)`；`previous_case_id` 唯一。
  - `hr.approval_case_step(case_id, position, employee_id, department_ids, hospital_role, action, status)`：限制條件照 `hr.roster_approval_step`（含 `decide` 與承接人檢查）。
  - `hr.approval_case_event(event_id, case_id, position, actor_id, action, created_at, reason, switch_id)`：`action IN ('submit','withdraw','approve','return','reject','effective','notify')`，原因最多 500 字。
  - `hr.approval_personal_route(p_employee integer, p_case_type text) RETURNS TABLE(department_id integer, initiator_role text, reason text, hospital_person integer, hospital_role text, hospital_action text, lower_steps jsonb)`：起算單位為員工目前單位；申請人在路徑上有有效指派時，發起身分為最低一層的角色，否則 `employee`；其餘交給 `hr.approval_resolve_route(單位, 員工, 發起單位, 類型)`。
  - `hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint) RETURNS bigint`：依路徑寫入案件、關卡（下層 `approve` 依序，院級末關 `hospital_action`）與 `submit` 紀錄；路徑原因寫入 `block_reason`。
  - `hr.approval_case_review(p_actor integer, p_case bigint, p_action text, p_position integer, p_reason text, p_hospital_action text, p_switch bigint) RETURNS jsonb`：`withdraw` 限申請人且尚無 `approve` 紀錄；`approve`／`return`／`reject` 的規則照 `hr.roster_approval_review`（目前關卡、`hr.roster_approval_step_active`、院級動作選擇、合併簽核、生效、知會、待處理原因）；成功回傳 `{caseId, status}`。案件列以 `FOR UPDATE` 鎖定。
  - `hr.approval_case_view(p_actor integer, p_case bigint) RETURNS jsonb`：不可查看時回傳 NULL。內容：`caseId, type, status, submittedAt, closedAt, applicant{employeeId,employeeNo,name,unit}, initiatorRole, blockReason, assignee, position, canReview, canReturn, canReject, needsHospitalAction, hospitalRecipient, canWithdraw, canResubmit, previousCaseId, steps[], events[]`；`steps` 與 `events` 的欄位同 `web/lib/roster-approval.ts` 的 `ApprovalStep`、`ApprovalEvent`（`events` 含 `operatedBy`、`operatorNo`）。可查看：申請人；路徑上的簽核人在 `position` ≤ 目前待簽關卡或已有其處理紀錄；知會對象在 `status='notified'` 之後。

- [ ] **Step 1: 寫失敗的測試**（以 `test_employee_maintenance.staff()` 的院級、部級、單位三層與 `test_my_attendance.Ward` 建立合成資料；本任務直接呼叫共用函式）
  - `test_route_skips_the_applicant_and_reaches_the_hospital`：一般員工 → 關卡為單位主管 `approve`、部級主管 `approve`、院級 `decide`；單位主管本人 → 只有部級 `approve` 與院級 `decide`；院級主管本人 → 只有院級 `approve` 且承接人是本人。
  - `test_review_follows_the_roster_rules`：單位主管核准 → `status` 仍為 `submitted`；部級主管核准未選院級動作 → 422「請選擇院級知會或簽核。」；選 `notify` → `approved`、末關 `notified`、紀錄依序 `submit, approve, approve, effective, notify`；非目前關卡的人 → 403；同一關再送一次 → 409。
  - `test_return_reject_and_withdraw`：退回未填原因 → 422；退回 → `returned` 且 `closed_at` 有值；駁回 → `rejected`；有人核准後申請人取回 → 409；無人處理時取回 → `withdrawn`。
  - `test_inactive_approver_blocks_the_case`：送出後結束單位主管的指派 → 該主管核准得 403，案件停在 `submitted`。
  - `test_view_follows_the_route`：部級主管在單位主管核准前 `approval_case_view` 為 NULL、核准後可見；院級知會對象在生效前為 NULL、生效後可見；無關員工為 NULL。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：在 migration 寫入四張表中的三張共用表、索引（`approval_case(employee_id, submitted_at)`、`approval_case_step(employee_id, case_id)`、`approval_case_event(case_id, event_id)`、`approval_case_event(actor_id, created_at)`）、RLS，以及上述四個函式。
- [ ] **Step 4**：把 migration 套用到 `wjcch_db_test` 後 `.\scripts\hr-db.ps1 verify`，新測試與既有 198 項全數通過。

### Task 2: 補打卡申請規則

**Files:**
- Modify: `database/migrations/20261210220000_add_punch_corrections.sql`
- Modify: `database/tests/test_punch_corrections.py`

**Interfaces:**
- Consumes: Task 1 的 `approval_case_open`、`approval_case_review`、`approval_case_view`；既有 `hr.attendance_shifts`。
- Produces:
  - 資料表 `hr.punch_correction(case_id PK, employee_id, work_date, shift jsonb, shift_start, shift_end, in_at, out_at, reason)`：檢查至少一端、時間範圍、上班早於下班、整分鐘、原因長度；索引 `(employee_id, work_date)`。
  - `hr.punch_correction_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb`，動作：
    - `corrections {month}` → `{month, today, firstMonth, lastMonth, exempt, hasAccount, shifts[], applications[]}`。`shifts` 為該月還有可申請一端的班次：`{date, shift, apply, pending}`，`shift` 同打卡紀錄的格式，`apply` 為可勾選的 `"in"`／`"out"`，`pending` 為 `{in?: caseId, out?: caseId}`（簽核中申請涵蓋的端點）。`applications` 為該月（依班表日期）的申請卡片：`{caseId, date, status, assignee, shift, inAt, outAt, submittedAt}`。可查詢的月份為上個月到本月。
    - `correctionRoute {}` → `{steps[], blockReason}`，供申請對話框預覽。
    - `correctionSubmit {date, inAt?, outAt?, reason, previousCaseId?}` → `{caseId}`；時間格式 `YYYY-MM-DDTHH:MM`（台北時間）。依員工取交易鎖後檢查：期間；所選端點可申請（上班遲到隨時，其他須班次已結束且已同步）、確實有問題、未被核准的補打卡涵蓋、沒有簽核中的申請涵蓋；時間範圍；原因；`previousCaseId` 須為本人已退回且同日的案件。快照存入 `shift`。
    - `correctionWithdraw {caseId}` → `approval_case_review(..., 'withdraw', ...)`。
    - `correctionCase {caseId}` → `approval_case_view` 加上 `correction{date, shift, inAt, outAt, reason, punches[]}`；不可查看時 404。
  - `hr.my_punch_corrections(p_login bytea, p_request jsonb) RETURNS jsonb`：`SECURITY DEFINER`，`hr.line_login_identity` 找不到員工時 401，否則以 `p_switch = NULL` 呼叫上一個函式。

- [ ] **Step 1: 寫失敗的測試**
  - `test_lists_shifts_that_need_a_correction`：本月一班遲到、一班缺卡、一班正常 → `shifts` 只有前兩班，`apply` 分別為 `["in"]` 與 `["out"]`；進行中的班次上班遲到 → 列出且 `apply` 為 `["in"]`；進行中只有一筆午後打卡（暫判早退）→ 不列出；兩個月前的月份 → 422。
  - `test_submit_checks_the_rules`：勾選沒有問題的一端 → 422；上班 = 結束時間 → 422；下班 = 結束 + 4 小時 1 分 → 422；晚於現在 → 422；原因 201 字 → 422；兩個月前的班次 → 422；只送上班 → `caseId`，清單的 `pending.in` 為該案、`apply` 剩 `["out"]`；再送上班 → 409；另送下班 → 成功，同班次兩件簽核中；他人的 `caseId` 查明細 → 404。
  - `test_open_shift_accepts_a_late_clock_in`：進行中的班次上班遲到 → 送出上班成功；送出下班 → 422；上班時間晚於現在 → 422。
  - `test_resubmit_after_return`：退回後以 `previousCaseId` 送出 → 新案件的 `previousCaseId` 指向前案；以簽核中的案件當前案 → 422。
  - `test_overnight_shift_takes_next_day_times`：22:00–次日 06:00 的班缺下班卡，送出 `outAt` 為次日 06:10 → 成功；次日 10:01 → 422。
  - `test_my_punch_corrections_follows_the_sign_in`：無效登入 → 401；有效登入等同以該員工呼叫。
- [ ] **Step 2**：執行確認 FAIL。
- [ ] **Step 3**：實作資料表與兩個函式。
- [ ] **Step 4**：重新套用測試庫並執行，全數通過。

### Task 3: 簽核人操作與出勤納入

**Files:**
- Modify: `database/migrations/20261210220000_add_punch_corrections.sql`
- Modify: `database/tests/test_punch_corrections.py`
- Create: `database/tools/rollback-punch-corrections.sql`

**Interfaces:**
- Produces:
  - `hr.approval_case_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb`，動作：
    - `approvalInbox {type: "punch_correction"}` → `{waiting[], notices[], recent[]}`；卡片 `{caseId, applicant, unit, date, shift, inAt, outAt, original, submittedAt, status, blockReason}`；`recent` 為本人最近 30 天核准、退回或駁回過的案件。
    - `approvalCase {caseId}` → 與 `correctionCase` 相同內容；不可查看時 404。
    - `approvalReview {caseId, decision: "approve"|"return"|"reject", position, reason, hospitalAction?}` → `approval_case_review`。
  - `hr.my_approval_cases(p_login bytea, p_request jsonb) RETURNS jsonb`：`SECURITY DEFINER`，同 `my_punch_corrections`。
  - 取代 `hr.roster_review_access(p_actor)`：原條件，再加上本人有目前待簽的共用案件關卡，或已送達的共用案件知會。
  - 取代 `hr.attendance_shifts`：已核准補打卡的一端改用補打卡時間判定，端點加上 `"corrected": true` 與 `"punchedAt"`（原本判為該端的打卡時間，沒有則省略）；原打卡在 `punches` 中改為 `extra`；簽核中的申請涵蓋的一端加上 `"pendingCaseId"`；當天不是上班班次時不套用。
  - 取代 `hr.admin_identity_switch_request`：讀取動作 `corrections`、`correctionRoute`、`correctionCase`、`approvalInbox`、`approvalCase` 以驗收對象呼叫；寫入動作 `correctionSubmit`、`correctionWithdraw`、`approvalReview` 加入 `writes` 清單，沿用管理者授權與 `switchId` 比對，並把切換編號傳給 `p_switch`。其餘內容與 `20261210130000` 相同。
  - 權限：新表與內部函式撤銷 PUBLIC 與 `WEB_ROLES`；`hr_web_pilot` 存在時授予 `my_punch_corrections`、`my_approval_cases` 的 EXECUTE。

- [ ] **Step 1: 寫失敗的測試**
  - `test_inbox_lists_my_waiting_notices_and_recent`：單位主管的 `waiting` 有一件；核准後移到 `recent`；部級主管選知會生效後，院級的 `notices` 有一件。
  - `test_attendance_uses_the_approved_correction`：07:06 遲到、下班缺卡的班補上班 06:58、下班 17:02 → 只送上班時判定不變、`in.pendingCaseId` 為該案、`out` 沒有；再送下班後兩端都有；核准後 `in` 為 `ok`、`corrected`、`punchedAt` 07:06，07:06 改為 `extra`，`out` 為 `ok`；把當天改成休假的新版本生效後 → 不套用。
  - `test_review_access_counts_corrections`：沒有主管指派、但有知會送達的人 → `roster_review_access` 為 true。
  - `test_identity_switch_applies_and_approves`：管理者切換為員工送出 → 紀錄的 `switch_id` 為該切換、`actor_id` 為員工；切換為主管核准成功；`switchId` 不符 → 409；一般員工呼叫 → 403。
  - `test_tables_and_internal_functions_are_private`：`WEB_ROLES` 都不能讀新表、不能執行內部函式；`hr_web_pilot` 可執行兩個入口。
- [ ] **Step 2**：執行確認 FAIL。
- [ ] **Step 3**：實作，並寫回復腳本：重建三個被取代函式的原內容（`attendance_shifts` 取自 `20261210160000`，`admin_identity_switch_request` 取自 `20261210130000`，`roster_review_access` 取自 `20261130150000`），刪除新函式與四張表，刪除 journal 列。
- [ ] **Step 4**：測試庫全數通過；在測試庫演練回復腳本，三個函式的 md5 回到套用前，再重新套用。

### Task 4: 補打卡頁

**Files:**
- Create: `web/lib/punch-correction.ts`、`web/lib/punch-correction.test.ts`、`web/lib/punch-correction-db.ts`
- Create: `web/app/corrections/page.tsx`、`web/app/api/corrections/route.ts`
- Create: `web/components/punch-corrections.tsx`、`web/components/punch-corrections.module.css`
- Modify: `web/lib/features.ts`、`web/components/portal.tsx`

**Interfaces:**
- Consumes: Task 2、3 的資料庫動作與回傳格式。
- Produces:
  - `web/lib/punch-correction.ts`：型別 `CorrectionMonth`、`CorrectionShift`、`CorrectionCard`、`CorrectionCase`、`CorrectionPost`（`correctionSubmit`／`correctionWithdraw`）；`correctionStatusLabels`；`correctionBounds(shift: AttendanceShift): { in: Bounds; out: Bounds }`（`Bounds = { min: string; max: string; minInclusive: boolean; maxInclusive: boolean }`，ISO 時間）；`resolveCorrectionTime(time: string, bounds: Bounds): string | null`（把 `HH:MM` 對應到範圍內唯一的台北日期時間，回傳 `YYYY-MM-DDTHH:MM`，不在範圍內回傳 null）；`correctionProblems(input, shift, now): Partial<Record<"in" | "out" | "reason", string>>`；`parseCorrectionPost(value: unknown): CorrectionPost | null`。
  - `punchCorrections<T>(mode, request, switchId?)`：沒有切換時呼叫 `hr.my_punch_corrections`（雲端與本機同一個 SQL；寫入用 `BEGIN READ WRITE` 交易，同 `rosterApproval`），有切換時走 `rosterSwitchRequest`。
  - `correctionFeature = { slug: "corrections", title: "補打卡", description: "列出需補打卡的班次，申請與查看簽核進度", icon: "fingerprint", group: "personal" }`；`featureForPath("/corrections")`；首頁個人服務在「我的打卡紀錄」之後顯示卡片，圖示 `Fingerprint`。

- [ ] **Step 1: 寫失敗的測試** `web/lib/punch-correction.test.ts`
  - `correctionBounds`：班次 06:00–17:00 → 上班 [04:00, 17:00)、下班 (06:00, 21:00]。
  - `resolveCorrectionTime`：22:00–次日 06:00 的下班範圍輸入 `06:10` → 次日 `06:10`；輸入 `10:01` → null；上班範圍輸入 `21:00` → 當日 21:00。
  - `correctionProblems`：上班晚於下班、晚於現在、原因空白或超過 200 字各回傳對應欄位的訊息；正確輸入回傳 `{}`。
  - `parseCorrectionPost`：缺 `reason`、多餘欄位、時間格式錯誤 → null。
- [ ] **Step 2**：`npm.cmd test` 確認 FAIL。
- [ ] **Step 3**：實作 `punch-correction.ts`、`punch-correction-db.ts`、API（來源與內容類型檢查、`rosterSwitchWriteScope` 同 `/api/roster/approval`）、頁面與元件。頁面依第 9 節：月份切換（上個月到本月）、需補打卡的班次（各端標示問題或「簽核中」）、我的申請；`?date=` 在那天還有可申請的一端時開啟申請對話框，否則開啟當天最近送出的申請明細；對話框中已有簽核中或已核准補打卡的一端顯示狀態、不能勾選；申請對話框用 UI SDK `Checkbox`、`TimeInput`、`Textarea`，路徑預覽來自 `correctionRoute`；明細沿用 `ApprovalSteps` 與處理紀錄的版面，提供取回與修改後重新送出。實作前讀 UI SDK `llms.txt` 與 `checkbox`、`time-input` 文件，並以 Modern Web Guidance 搜尋表單與時間輸入的指引。
- [ ] **Step 4**：`npm.cmd test` 與 `npx.cmd tsc --noEmit -p .` 通過。

### Task 5: 主管簽核的補打卡分頁與打卡紀錄調整

**Files:**
- Create: `web/components/approval-type-tabs.tsx`、`web/components/correction-approvals.tsx`、`web/app/api/approvals/route.ts`
- Modify: `web/app/approvals/page.tsx`、`web/components/roster-approval-actions.tsx`、`web/lib/punch-correction-db.ts`、`web/lib/attendance.ts`、`web/lib/attendance.test.ts`、`web/components/attendance-view.tsx`

**Interfaces:**
- Produces:
  - `approvalCases<T>(mode, request, switchId?)`：同 `punchCorrections`，入口為 `hr.my_approval_cases`。
  - `ApprovalTypeTabs({ current, counts }: { current: "roster" | "corrections"; counts: { roster: number; corrections: number } })`：以兩個連結（`/approvals`、`/approvals?type=corrections`）呈現，目前那頁加 `aria-current="page"`，不用 ARIA tabs，因為各自是獨立網址。
  - `ApprovalAction` 新增選填 props `endpoint`（預設 `/api/roster/approval`）、`noun`（預設「班表簽核」，用於處理中與錯誤訊息）、`description`（覆蓋該動作的說明）；補打卡的請求為 `{ action: "approvalReview", caseId, decision, position, reason, hospitalAction? }`。
  - `rosterApprovalFeature.description` 改為「簽核班表與補打卡、查看知會」。
  - `attendance.ts`：`AttendanceEndpoint` 加 `corrected?: boolean; punchedAt?: string`；`AttendanceEndpoint` 另加 `pendingCaseId?: string`；`dayActions` 的補打卡：加上期間檢查「只能申請本月與上個月的補打卡。」；上班遲到時不論班次是否結束都回傳 null；班次進行中或同步中又沒有上班遲到時回傳「上班遲到可隨時申請，其他問題在班次結束 30 分鐘後申請。」；任一端有 `pendingCaseId` 時回傳 null（按鈕開啟補打卡頁的當天）。
- [ ] **Step 1: 寫失敗的測試** `web/lib/attendance.test.ts`
  - 兩個月前有問題的班次 → 補打卡停用原因為「只能申請本月與上個月的補打卡。」。
  - 進行中的班次上班遲到 → 補打卡可用；進行中只有一筆午後打卡 → 停用原因為「上班遲到可隨時申請，其他問題在班次結束 30 分鐘後申請。」。
  - 下班有 `pendingCaseId`、上班正常 → 補打卡可用。
  - 上班 `corrected` 且為 `ok`、下班 `ok` → `dayIssues` 為空，`daySummary` 含「補打卡」。
- [ ] **Step 2**：`npm.cmd test` 確認 FAIL。
- [ ] **Step 3**：實作。主管簽核頁：權限依 `reviewAccess`（Task 3 已擴充）；`type=corrections` 顯示補打卡的待簽、知會、最近處理與案件明細（`case` 參數）；預設分頁依第 10 節（只有補打卡有待辦時開補打卡）。打卡紀錄：補打卡按鈕改為連到 `/corrections?date=YYYY-MM-DD`；明細顯示「補打卡 06:58 · 原打卡 07:06」，有簽核中申請的一端顯示「補打卡簽核中」。
- [ ] **Step 4**：`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build` 通過。

### Task 6: 文件、驗證與交付

**Files:**
- Modify: `docs/development-requirements.md`（§2.1、§2.5、§3.1、§3.5、§7）、`docs/approval-workflow.md`（新增個人申請的起算規則與補打卡）、`web/README.md`、`database/README.md`

- [ ] **Step 1**：更新文件，§2.5 加入第 15 節的按鈕清單，`database/README.md` 說明新表、函式、權限與回復順序。
- [ ] **Step 2**：以暫時的合成資料頁核對補打卡頁、申請對話框、主管簽核補打卡分頁與案件明細、打卡紀錄明細；檢查 320 CSS px、200% 文字、鍵盤、觸控、減少動態效果、主控台與伺服器無錯誤。暫時頁在提交前刪除。
- [ ] **Step 3**：套用正式環境：重新計算 checksum，`apply_migration` 後寫入 journal；核對新表、函式 md5、各角色權限與 journal。
- [ ] **Step 4**：只暫存本計畫的檔案（共用檔只暫存本計畫的區塊），在暫時 worktree 以暫存內容跑型別檢查與測試，提交並推送 `main`，確認 Vercel 部署 READY 與線上頁面回應。
