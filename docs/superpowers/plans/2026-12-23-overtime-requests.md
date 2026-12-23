# 加班申請與認列（第 1 步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 同仁可申請加班、主管逐級簽核，核准後依打卡認列時數，忘記打卡時可申請加班的補打卡。

**Architecture:** 加班與加班補打卡各用一張新資料表，掛在共用簽核案件 `hr.approval_case`。認列時數由 `hr.overtime_results` 每次即時計算，不修改 `hr.attendance_shifts`。網頁新增 `/overtime`，並在主管簽核、補打卡、打卡紀錄、首頁與 Email 接上同一份資料。

**Tech Stack:** PostgreSQL 17（schema `hr`）、pytest（`wjcch-collector-test:hr-modes`）、Next.js 16、React 19、`@ui-sdk/react`、CSS modules、GSAP、Node test runner。

**Spec:** [設計文件](../specs/2026-12-23-overtime-design.md)，本計畫實作第 1–6、8、9.1、10 節第 1 步。補休的使用（第 7、9.2 節）另寫計畫。

## 規格補充

設計文件沒有寫明、由本計畫定案的細節，隨計畫一併確認：

1. **小夜班後的加班**：前一天的班剛好在 24:00 結束或更早結束，只要與加班間隔不到 3 小時、且比當天的班更近，也歸屬前一天，與大夜班相同。
2. **夾在兩班之間的加班**：與前後兩班都不到 3 小時時，只併入較近的一班，距離相同時併入前一班，不把兩班連成一段。
3. **累計時數**：缺卡的加班已完成比對，以 0 計；沒有打卡帳號的以申請時段計。
4. **超出核准時段的提醒**：只看該段出勤最外側的加班，夾在中間的加班不提醒。
5. **7 天期限**：以加班開始的日曆日計算。
6. **資料庫清單細化**：設計文件第 9.1 節之外，另有 4 個內部輔助函式 `hr.overtime_start_date`、`hr.overtime_work_date`、`hr.overtime_quote`、`hr.overtime_correction_request`，權限與其他內部函式相同，不新增資料表或欄位。
7. **啟用日**（2026-12-23 已由 `20261224180000_drop_overtime_start_date` 取消，以下各處的 `hr.overtime_start_date`、`startDate`、`overtimeFrom` 不再適用）：由 `hr.overtime_start_date` 回傳固定日期，加班開始的日曆日早於這天時不能申請。驗收期間先用上線當天，正式日期由使用者決定後以小型 migration 更新。

## Global Constraints

- Migration 為 `database/migrations/20261224100000_add_overtime_requests.sql`。開工時若已有更晚的版本，改用更晚的時間。回復腳本為 `database/tools/rollback-overtime.sql`。
- 不修改 `hr.attendance_shifts`、`hr.punch_correction`、`hr.employee_month_minutes`，不回填或修改既有資料。
- 被取代的函式以正式環境當時的內容為基礎，只加入加班的部分，呼叫方式、擁有者與權限不變。
- 申請時間為 5 分鐘的倍數；認列以分鐘保存，不到 5 分鐘以 0 計。
- 單日上限 720 分鐘，每月上限 2760 分鐘；剛好等於不算超過。
- 補休與加班費的代碼為 `comp_leave`、`pay`，畫面文字為「補休」「加班費」，不顯示補休餘額。
- 加班原因 1–200 字。信件、簽核卡片與「單位出勤」都不含加班原因。
- 內部函式與新表撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot`；只授予 `hr_web_pilot` 執行 `hr.my_overtime_requests`。
- 介面使用 UI SDK 與共用樣式，說明只用 placeholder，必填以星號標示，不寫「必填」。觸控目標至少 48px，320px 與 200% 文字時頁面不橫向捲動。
- 正式資料庫套用完成前不提交 `web/` 的變更，因為同資料夾的其他工作階段推送 `main` 時會一併上線。只提交本計畫的檔案。

## Review Focus

- 一般上下班相差一兩分鐘、當天沒有加班：認列 0，不顯示成 1 分鐘的加班。（Task 2）
- 調班後核准的加班時段變成上班：重疊部分自動扣除，不重複計算。（Task 2）
- 加班跨到還沒有生效班表的下個月，或跨午夜：歸屬日與月份正確，仍可送出。（Task 3）
- 連按兩次送出，或兩個裝置同時送出同一時段：只成立一件。（Task 3）
- 主管開啟案件時加班已結束但尚未核准：看得到打卡與認列試算，不影響正式累計。（Task 3）

## 測試指令

資料庫測試（把檔名換成要跑的測試）：

```powershell
$w=(Get-Location).Path; docker run --pull never --rm --user 0:0 --network wjcch_default --mount "type=bind,source=$w,target=/workspace" --mount "type=bind,source=$w\collector\src,target=/app/src,readonly" --env HR_INTEGRATION=1 -w /workspace/collector wjcch-collector-test:hr-modes python -B -m pytest -q -p no:cacheprovider /workspace/database/tests/test_overtime.py
```

開發期間以 `psql` 套用到 `wjcch_db_test`，不寫 journal。migration 改過後先執行回復腳本再套用：

```powershell
Get-Content -Raw -Encoding UTF8 database/migrations/20261224100000_add_overtime_requests.sql | docker exec -i wjcch psql -X -w -U db_owner -d wjcch_db_test -v ON_ERROR_STOP=1 -1
```

網頁在 `web/` 執行 `npm.cmd test`、`npm.cmd run typecheck`、`npm.cmd run build`。

---

### Task 1: 畫面示意圖

**Files:** 不改 repo 檔案。

- [ ] **Step 1:** 讀 UI SDK `llms.txt` 與相關元件文件、Modern Web Guidance 的表單與時間輸入指引、`docs/development-requirements.md` §2.4–2.6，決定 5 分鐘時間選單與日期選單的呈現方式。
- [ ] **Step 2:** 製作 1280px 與 375px 示意圖：加班申請頁、申請對話框（一般、事前超過上限、事後超過上限）、主管簽核的加班清單與明細、補打卡清單的加班項目、打卡紀錄的當日明細。內容依設計文件第 8 節與第 8.6 節按鈕清單。
- [ ] **Step 3:** 交使用者確認。確認後才開始 Task 2，確認的圖作為 Task 6、7 的版面規格。

### Task 2: 資料表與認列計算

**Files:**
- Create: `database/migrations/20261224100000_add_overtime_requests.sql`、`database/tools/rollback-overtime.sql`
- Test: `database/tests/test_overtime.py`

**Interfaces:**
- Consumes: `hr.roster_day_segments`、`hr.shift_breaks`、`hr.leave_taken`；測試的 `Ward`、`Org`、`at`、`judge_breaks_from`。
- Produces:
  - `approval_case_case_type_check` 與 `email_notification_kind_check` 加上 `overtime`、`overtime_correction`。
  - `hr.overtime_request(case_id PK, employee_id, work_date, starts_at, ends_at, compensation, reason, snapshot jsonb NOT NULL)`，索引 `ix_overtime_request_employee(employee_id, work_date)`。
  - `hr.overtime_correction(case_id PK, overtime_case_id, employee_id, in_at, out_at, reason, snapshot jsonb NOT NULL)`，索引 `ix_overtime_correction_overtime(overtime_case_id)`。
  - `hr.overtime_work_date(p_employee integer, p_starts timestamptz, p_ends timestamptz) RETURNS date`
  - `hr.overtime_results(p_employee integer, p_from date, p_to date, p_extra bigint) RETURNS TABLE(case_id bigint, work_date date, result jsonb)`：歸屬日在範圍內的已核准加班，另加 `p_extra` 指定的一件（供試算，不論狀態）。
  - `result` 的格式：`{state, minutes, inAt, inCorrected, outAt, outCorrected, earlyMinutes, lateMinutes, apply, pending}`。`state` 為 `upcoming`、`pending`、`counted`、`missing`、`no_account`；`apply` 為可申請補打卡的 `"in"`、`"out"`；`pending` 為 `{in?: caseId, out?: caseId}`。

**認列的算法**（簽章與測試無法決定的部分）：

1. **班次區塊**：每個上班日的時段扣除已核准請假，在 `hr.shift_breaks` 的休息處切開；每塊取剩餘時段的最早與最晚時間，沒有剩餘的略過。讀取範圍前後各多兩天。
2. **加班串**：相鄰加班間隔不到 3 小時、中間沒有班次區塊時成為一串。每串併入間隔不到 3 小時的較近區塊，相同時併入前一塊；都不符合時自成一段。
3. **打卡視窗**：每段為開始前 2 小時到結束後 4 小時。相鄰兩段重疊時沿用 `attendance_shifts` 的 `opens_at`、`closes_at` 公式；最早與最晚打卡、只有一筆時的判斷也沿用同一函式的 `paired` 規則，時間截到分鐘。
4. **需要哪一端**：自成一段，或加班早於所併區塊的開始時，需要上班卡；自成一段，或晚於所併區塊的結束時，需要下班卡。
5. **採用的時間**：依序為該件加班已核准的加班補打卡、該區塊對應一端已核准的補打卡（含中間休息的 `punch_correction_break`）、打卡。同一端有多件時取最新。
6. **認列**：核准時段落在需要的上下班卡之間的部分，減去第 1 點的班次時段，不到 5 分鐘為 0。
7. **狀態**：未結束為 `upcoming`；免打卡人員結束後直接以核准時段減去班次為 `counted`；結束未滿 30 分鐘或卡機未同步為 `pending`；沒有帳號為 `no_account`；需要的一端沒有時間為 `missing`、0 分鐘；其餘為 `counted`。
8. **可補打卡**：狀態為 `counted` 或 `missing`，需要的一端缺卡、上班卡晚於加班開始或下班卡早於加班結束，且該端沒有核准或簽核中的加班補打卡。

- [ ] **Step 1: 寫失敗的測試。** `overtime(conn, person, starts, ends, status="approved", compensation="comp_leave")` 直接寫入案件與加班，做法同 `test_leave_requests.leave_row`。
  - `test_results_follow_the_examples`：設計文件第 6.1 節六個例子的 `minutes` 為 120、107、0、115、180、0；最後一例 `state` 為 `missing`、`apply` 為 `["out"]`，其餘為 `counted`。
  - `test_a_minute_or_two_is_not_overtime`：17:00–19:00，下班卡 17:04 → 0；17:05 → 5。
  - `test_overtime_before_the_shift_needs_the_clock_in`：06:00–08:00，打卡 06:10、17:02 → 110；只有 17:02 → `missing`、`["in"]`。
  - `test_chain_and_gap`：17:00–19:00 與 20:00–22:00，打卡 07:55、22:03 → 各 120，只有第二件 `lateMinutes` 為 0 且第一件也為 0；下班卡 22:40 → 只有第二件 `lateMinutes` 為 40。
  - `test_between_two_shifts_joins_the_nearer_one`：白班 08–17 後接隔日 00–08 大夜，加班 17–22，打卡 07:55、18:02、23:50、次日 08:05 → 62。
  - `test_split_shift_stays_split`：以 `judge_breaks_from` 啟用中間打卡，班次 08–12、17–21，加班 12–14，打卡 07:55、14:03、16:55、21:02 → 120。
  - `test_roster_and_leave_change_the_result`：核准 17–19 後，當天改為 08–18 的班 → 60；班次 13–17 核准請假、打卡 07:55、12:02、19:05 → 自成一段，`missing`、`["in"]`。
  - `test_approved_corrections_come_first`：班次的補打卡 `out_at` 19:00 → 120；再核准加班補打卡 `out_at` 18:30 → 90、`outCorrected` 為 true。
  - `test_states`：未結束、結束 10 分鐘、卡機未同步、沒有帳號、免打卡（核准 120 → 120）。
  - `test_work_date`：大夜 00–08 後 08–10 歸班次的日期；前一天 22:00–次日 08:00 後 08–10 歸前一天；小夜 16–24 後 00–02 歸前一天；前一天的班 08–17、當天休假 09–12 歸當天；前一天跨夜班到 08:00、當天 10–18 的班，加班 09:30–10:00 歸當天。
  - `test_tables_reject_bad_rows`：非 5 分鐘倍數、超過 24 小時、結束不晚於開始、原因 0 與 201 字、未知的 `compensation`、加班補打卡兩端皆空、上班不早於下班，各自被限制擋下。
- [ ] **Step 2:** 執行，確認因資料表不存在而失敗。
- [ ] **Step 3:** 寫 migration 的限制、資料表、索引、RLS 與兩個函式，並寫回復腳本：有加班、加班補打卡案件或相關通知時 `RAISE EXCEPTION` 中止，否則刪除物件、還原限制與 journal 列。
- [ ] **Step 4:** 套用後測試通過。
- [ ] **Step 5:** 提交 `Count overtime from the punches around it`。

### Task 3: 申請規則

**Files:** Modify: migration、回復腳本；Test: `database/tests/test_overtime.py`

**Interfaces:**
- Consumes: Task 2；`hr.approval_case_open`、`approval_case_review`、`approval_case_view`、`approval_personal_route`、`employee_month_minutes`、`long_leaves`、`roster_effective_day`、`roster_approval_error`。
- Produces:
  - `hr.overtime_start_date() RETURNS date`：啟用日，`IMMUTABLE`，只有一個日期常數。
  - `hr.overtime_usage(p_employee integer, p_work_date date, p_minutes integer, p_except bigint) RETURNS jsonb`：`{shiftMinutes, dayMinutes, monthMinutes, dayLimit: 720, monthLimit: 2760, overDay, overMonth}`。`dayMinutes` 為班次（扣已核准請假）加同歸屬日的加班與 `p_minutes`；`monthMinutes` 為當月加班加 `p_minutes`；都不含 `p_except`。
  - `hr.overtime_quote(p_employee integer, p_starts timestamptz, p_ends timestamptz, p_previous bigint) RETURNS jsonb`：`{workDate, minutes, late, usage, problem}`，`problem` 為不能送出的原因或 null。
  - `hr.overtime_card(p_case bigint)`：`{caseId, applicant, employeeNo, unit, workDate, startsAt, endsAt, minutes, compensation, late, overDay, overMonth, submittedAt, closedAt, status, blockReason}`。
  - `hr.overtime_detail(p_actor integer, p_case bigint)`：`approval_case_view` 加上 `overtime: {workDate, shift, startsAt, endsAt, minutes, compensation, reason, late, usage, monthScheduledMinutes, punches: [{at}], result}`。`punches` 為開始前 2 小時到結束後 4 小時的打卡；加班結束後才有 `result`；`usage` 只在簽核中或已核准時提供。
  - `hr.overtime_request_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb` 與 `hr.my_overtime_requests(p_login bytea, p_request jsonb) RETURNS jsonb`（`SECURITY DEFINER`，未登入回 401）。動作：
    - `overtimes {month}` → `{month, today, startDate, firstMonth, lastMonth, hasAccount, exempt, summary: {countedMinutes, compMinutes, payMinutes, limitMinutes, monthLimit}, days, applications}`。月份為近一年到下個月。`days` 為今天前 7 天與啟用日較晚者起、當月班表已生效的每一天：`{date, kind, name, segments}`。`applications` 依歸屬日列出：`{caseId, workDate, startsAt, endsAt, minutes, compensation, status, assignee, late, submittedAt, blockReason, result}`，新的在前。
    - `overtimeRoute {}`：格式同 `correctionRoute`。
    - `overtimeQuote {startsAt, endsAt, previousCaseId?}` → `overtime_quote`。
    - `overtimeSubmit {startsAt, endsAt, compensation, reason, previousCaseId?}` → `{caseId}`。
    - `overtimeWithdraw {caseId}`、`overtimeCase {caseId}`。
  - 時間格式為台北時間 `YYYY-MM-DDTHH:MM`。

**`problem` 的文字**，依序檢查，送出時以 422 回覆同一句：`加班時間以 5 分鐘為一格。`、`結束時間要晚於開始時間。`、`一件加班最多 24 小時。`、`找不到可重新送出的退回案件。`、`重新送出時不能更改加班日期。`、`加班申請自 {M} 月 {D} 日起使用，之前的加班請依原方式登記。`、`只能補申請 7 天內的加班。`、`{N} 月班表尚未生效，不能申請加班。`、`長假期間不能申請加班。`、`免打卡人員請在加班結束後申請。`、`加班時間與班次重疊。`、`加班時間與另一件加班重疊。`、`超過單日 12 小時上限，不能事前申請。`、`超過每月 46 小時上限，不能事前申請。`。送出另檢查 `請選擇補休或加班費。`、`請填寫加班原因，最多 200 字。`。

- [ ] **Step 1: 寫失敗的測試。** 日期一律由今天推算，並在測試交易中把 `hr.overtime_start_date` 改為一年前。
  - `test_nothing_before_the_start_date`：啟用日設為昨天，前天的加班被擋、昨天的可送出，`days` 從昨天開始。
  - `test_submit_before_and_after`：明天的加班 `late` 為 false；3 天前為 true；7 天前可送出；8 天前回 7 天期限的訊息。
  - `test_submit_refuses`：上列每一句各一個案例；班次中間休息時段可送出；與前一天跨夜班重疊會擋下；已退回、駁回、取回的加班不算重疊。
  - `test_limits`：8 小時班加事前 4 小時可送出，多 5 分鐘被擋；事後同樣時段可送出且 `usage.overDay` 為 true；當月累計 2760 可送出、2765 被擋；半天已核准請假後單日可多加班 4 小時；已認列 107 分的加班以 107 計，缺卡的以 0 計。
  - `test_crossing_midnight_and_month`：月底 22:00–次日 02:00 歸月底那天；下個月班表未生效仍可送出。
  - `test_resubmit`：退回後第 10 天可改時間與補休選擇重新送出；改日期被擋；退回滿 31 天被擋；同一件不能重送兩次。
  - `test_parallel_submissions`：兩個連線同時送出重疊時段，一件成立、一件回重疊訊息，做法同 `test_feature_access.test_concurrent_grants_keep_one`，結束時清除提交的合成資料。
  - `test_exempt_and_no_account`：免打卡人員事前申請被擋、事後可送出；沒有帳號可送出。
  - `test_detail_previews_the_result`：簽核中且已結束的案件，主管看到 `result.minutes`，但 `overtimes` 的 `countedMinutes` 為 0；非路徑上的人回 404；院級在案件送達前回 404。
  - `test_route_matches_corrections`：一般員工、單位主管、院級本人的 `overtimeRoute` 與 `correctionRoute` 相同。
  - `test_my_overtime_requests_follows_the_sign_in`：無效登入 401；取回後可另提。
- [ ] **Step 2:** 執行，確認失敗。
- [ ] **Step 3:** 實作。`overtimeSubmit` 先取 `pg_advisory_xact_lock(7101, p_actor)` 再重跑 `overtime_quote`；`snapshot` 存 `{shift, usage, late}`。
- [ ] **Step 4:** 重新套用後測試通過。
- [ ] **Step 5:** 提交 `Take overtime requests with the day and month limits`。

### Task 4: 加班補打卡與主管簽核

**Files:** Modify: migration、回復腳本；Test: `database/tests/test_overtime.py`

**Interfaces:**
- Consumes: Task 2、3。
- Produces:
  - `hr.overtime_correction_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb`：處理送出。
  - `hr.overtime_correction_card(p_case bigint)`：`{caseId, applicant, employeeNo, unit, date, overtime: {startsAt, endsAt}, inAt, outAt, submittedAt, closedAt, status, blockReason}`。
  - `hr.overtime_correction_detail(p_actor integer, p_case bigint)`：`approval_case_view` 加上 `correction: {date, overtime: {caseId, startsAt, endsAt, minutes}, result, punches, inAt, outAt, reason}`，`result` 為送出當時的快照。
  - 取代 `hr.punch_correction_request`：`corrections` 多回傳 `overtime: [{caseId, date, startsAt, endsAt, result}]`（`apply` 不為空或有簽核中的一端）與 `overtimeApplications`；`correctionSubmit` 帶 `overtimeCaseId` 時交給上述函式；`correctionWithdraw`、`correctionCase` 接受兩種案件。
  - 取代 `hr.approval_case_request`：`approvalInbox` 接受 `overtime`；`punch_correction` 納入 `overtime_correction`；`approvalCase`、`approvalReview` 支援兩種新案件。

- [ ] **Step 1: 寫失敗的測試**
  - `test_correct_a_missing_end`：休假日 09–12 只有上班卡 → 列在 `overtime`、`apply` 為 `["out"]`；送出 12:05 後 `pending.out` 為該案；核准後 `minutes` 為 180、項目消失。
  - `test_correction_refuses`：未核准或未完成比對的加班、沒有問題的一端、已有簽核中（409）、已核准的一端、上班早於開始前 2 小時、下班晚於結束後 4 小時、晚於現在、上班不早於下班、原因 0 與 201 字、他人的加班、兩個月前的加班。
  - `test_correction_leaves_attendance_alone`：核准前後 `hr.attendance_shifts` 的結果完全相同。
  - `test_overtime_inbox`：主管核准後移到 `recent`；最後一位主管選知會時院級在 `notices`；`punch_correction` 分頁同時列出兩種補打卡，`overtime` 分頁只有加班；卡片不含 `reason`。
  - `test_return_reject_withdraw`：兩種案件的退回、駁回、取回與重新送出。
- [ ] **Step 2:** 執行，確認失敗。
- [ ] **Step 3:** 實作，並在回復腳本重建兩個被取代函式的原內容。
- [ ] **Step 4:** 重新套用後，`test_overtime.py`、`test_punch_corrections.py`、`test_leave_requests.py`、`test_shift_swaps.py`、`test_leave_cancellation.py`、`test_profile_changes.py` 通過。
- [ ] **Step 5:** 提交 `Correct overtime punches and review overtime`。

### Task 5: 打卡紀錄、首頁件數、Email、身分切換與回復

**Files:** Modify: migration、回復腳本、`database/tests/test_home_attention.py`、`database/tests/test_email_notifications.py`；Test: `database/tests/test_overtime.py`

**Interfaces:**
- Produces:
  - 取代 `hr.attendance_month`：多回傳 `overtime: [{caseId, date, startsAt, endsAt, minutes, compensation, status, result}]`，列出當月歸屬日的簽核中與已核准加班，不含原因；另回傳 `overtimeFrom`（啟用日）。
  - 取代 `hr.home_attention_items`：新增 `overtime` 清單 `[{caseId, startsAt, endsAt, minutes, compensation, reason}]`（退回未滿 30 天且未重送，`reason` 為退回原因）；`corrections` 每件加班多一筆 `{date, overtime: {startsAt, endsAt}, missing, caseId, reason}`，只計缺卡與退回。
  - 取代 `hr.my_attention_items` 與 `hr.admin_identity_switch_request`：`card` 接受 `overtime`；身分切換讀取 `overtimes`、`overtimeRoute`、`overtimeQuote`、`overtimeCase`，寫入 `overtimeSubmit`、`overtimeWithdraw`。
  - 取代 `hr.email_due_items`：`overtime` 連到 `/approvals?type=overtime&case=%s`，`overtime_correction` 連到 `/approvals?type=corrections&case=%s`，內容取自各自的卡片。

- [ ] **Step 1: 寫失敗的測試**
  - `test_attendance_month_lists_overtime`：簽核中與已核准各一件；移除 `overtime` 與 `overtimeFrom` 後與改版前的 `attendance_month` 相同；`hr.unit_attendance` 的個人明細有同一份清單且沒有 `reason`。
  - `test_attention`：退回的加班計 1，重送後為 0；加班缺卡使 `corrections` 加 1，只有早走不加。
  - `test_emails`：兩種案件各通知目前關卡一次，明細不含原因。
  - `test_identity_switch`：切換後送出與核准，案件記錄 `switch_id`；`switchId` 不符回 409；一般員工回 403。
  - `test_overtime_objects_are_private`：新表與內部函式沒有任何網頁角色的權限，`hr_web_pilot` 只能執行 `my_overtime_requests`。
  - `test_home_attention.py` 的 `PERSONAL` 加上 `overtime`。
- [ ] **Step 2:** 執行，確認失敗。
- [ ] **Step 3:** 實作並補齊權限區塊與回復腳本。
- [ ] **Step 4:** 套用前記下 7 個被取代函式的 md5；在同一交易執行「套用、回復」，確認 md5 與兩個限制條件回到原值，再重新套用。
- [ ] **Step 5:** 執行 `database/tests` 全部測試，全數通過。
- [ ] **Step 6:** 提交 `Show overtime in attendance, attention, email and identity switch`。

### Task 6: 加班申請頁

**Files:**
- Create: `web/lib/overtime.ts`、`web/lib/overtime.test.ts`、`web/lib/overtime-db.ts`、`web/app/overtime/page.tsx`、`web/app/api/overtime/route.ts`、`web/components/overtime-requests.tsx`、`web/components/overtime.module.css`、`web/components/overtime-art.tsx`
- Modify: `web/lib/punch-correction-db.ts`（`caseRequest` 的入口與 `writes`）、`web/lib/features.ts`、`web/lib/features.test.ts`、`web/components/feature-icons.ts`、`web/components/portal.tsx`、`web/lib/attention-items.ts`、`web/lib/home-attention.ts` 與兩者的測試

**Interfaces:**
- Consumes: Task 3–5 的動作與格式。
- Produces:
  - 型別 `Compensation`、`OvertimeResult`、`OvertimeUsage`、`OvertimeDay`、`OvertimeMonth`、`OvertimeApplication`、`OvertimeQuote`、`OvertimeCard`、`OvertimeCase`、`OvertimePost`，欄位同 Task 2、3。
  - `compensationLabels`、`overtimeStateLabels`（待加班、比對中、已認列、缺卡、無法認列）。
  - `formatMinutes(minutes: number): string`
  - `overtimeEnd(date: string, start: string, end: string): { startsAt: string; endsAt: string; nextDay: boolean }`
  - `usageWarnings(usage: OvertimeUsage): string[]`
  - `resultText(result: OvertimeResult, startsAt: string, endsAt: string): { label: string; tone: Tone; notes: string[] }`
  - `parseOvertimePost(value: unknown): OvertimePost | null`
  - `overtimeRequests<T>(mode, request, switchId?)`，經 `caseRequest` 呼叫 `hr.my_overtime_requests`。
  - `overtimeFeature = { slug: "overtime", title: "加班申請", description: "申請加班、查看認列時數與簽核進度", icon: "timer", group: "personal" }`，位於請假/調班之後；`attentionSlugs` 與 `switchedSlugs` 加上 `overtime`。

- [ ] **Step 1: 寫失敗的測試**
  - `formatMinutes`：107 →「1 小時 47 分」、120 →「2 小時」、45 →「45 分」、0 →「0 分」。
  - `overtimeEnd`：`("2026-12-22", "22:00", "02:00")` → 結束 `2026-12-23T02:00`、`nextDay` 為 true；開始與結束相同視為次日。
  - `usageWarnings`：`dayMinutes` 720、`monthMinutes` 2760 → `[]`；725 與 2880 → `["當日工時將達 12 小時 5 分，超過 12 小時", "本月加班將達 48 小時，超過 46 小時"]`。
  - `resultText`：下班卡 19:40、`lateMinutes` 40 → notes 含「打卡到 19:40，超出核准時段 40 分鐘」；缺下班卡 → label「缺下班卡」、tone `issue`。
  - `parseOvertimePost`：非 5 分鐘倍數、多餘欄位、未知 `compensation`、空白原因 → null。
  - `features`、`home-attention` 測試納入 `overtime`。
- [ ] **Step 2:** `npm.cmd test`，確認失敗。
- [ ] **Step 3:** 實作程式庫、API（檢查同 `web/app/api/corrections/route.ts`；`overtimeQuote` 為讀取）與頁面。頁面支援 `?month=`、`?date=`、`?case=`；日期帶入後開始時間預設為當天下班時間；時段變更後重新試算，較舊的回應不得覆蓋較新的結果；事前超過上限時停用送出。第一步的補休說明寫「補休時數先累積，使用功能開放後即可請假」。
- [ ] **Step 4:** `npm.cmd test`、`npm.cmd run typecheck` 通過。

### Task 7: 主管簽核、補打卡、打卡紀錄與通知

**Files:**
- Create: `web/components/overtime-approvals.tsx`
- Modify: `web/app/approvals/page.tsx`、`web/components/approval-type-tabs.tsx`、`web/lib/punch-correction.ts`、`web/lib/punch-correction.test.ts`、`web/components/punch-corrections.tsx`、`web/app/corrections/page.tsx`、`web/components/correction-approvals.tsx`、`web/lib/attendance.ts`、`web/lib/attendance.test.ts`、`web/components/attendance-view.tsx`、`web/lib/home-attention.ts`、`web/lib/home-attention.test.ts`、`web/lib/home-attention-db.ts`、`web/lib/email-notifications.ts`、`web/lib/email-notifications.test.ts`

**Interfaces:**
- Consumes: Task 4–6。
- Produces:
  - `OvertimeApprovals({ inbox })`、`OvertimeReviewCase({ detail })`；分頁順序為班表、補打卡、請假/調班、加班、個人資料，未指定分頁時依此順序開啟第一個有待辦的分頁。
  - `ApprovalsParts` 加上 `overtime: number | null`；`ApprovalCaseRequest` 的 `type` 加上 `overtime`。
  - `CorrectionPost` 的送出加上 `overtimeCaseId?: string`（帶入時不得有 `breaks`）；`OvertimeCorrectionItem`、`OvertimeCorrectionCard`、`OvertimeCorrectionCase`，以是否有 `overtime` 欄位區分。
  - `MyAttendance.overtime?: AttendanceOvertime[]`、`MyAttendance.overtimeFrom?: string`；`dayActions` 增加第 5 個參數 `overtimeFrom?: string`；`AttendanceAction` 加上 `"overtime"`；`overtimeMinutes(items): number`。
  - `EmailItemKind` 加上 `overtime`（加班申請待您簽核）、`overtime_correction`（加班補打卡待您簽核）。

- [ ] **Step 1: 寫失敗的測試**
  - `approvalsAttention`：五個部分相加；`overtime` 為 null 時回傳 null。
  - `dayActions`：當月班表已生效且在 7 天內或未來 → `overtime` 為 null（可申請）；8 天前 →「只能補申請 7 天內的加班。」；整月沒有生效班表 →「這個月的班表尚未生效。」；長假 →「長假期間不能申請加班。」；早於啟用日 →「加班申請自 1 月 1 日起使用。」；休假日可申請。
  - `overtimeMinutes`：只加總 `state` 為 `counted` 的時數。
  - `parseCorrectionPost`：帶 `overtimeCaseId` 與一端時間通過；同時帶 `breaks` → null。
  - Email：加班的內容列出「時間」「時數」「換成」，事後補申請與超過上限各有一行文字；兩種信都不含原因。
- [ ] **Step 2:** `npm.cmd test`，確認失敗。
- [ ] **Step 3:** 依確認的示意圖實作。明細警示用圖示加 `usageWarnings` 文字；簽核說明為「核准本關後送到下一關；所有必要簽核完成時加班生效，時數依打卡認列。」。打卡紀錄的加班列在沒有班的日子也要顯示；從「單位出勤」開啟時不顯示按鈕與案件連結。
- [ ] **Step 4:** `npm.cmd test`、`npm.cmd run typecheck`、`npm.cmd run build` 通過。

### Task 8: 文件、驗證與上線

**Files:** Modify: `docs/development-requirements.md`（§2.4、§2.5、§3.1–§3.6）、`docs/approval-workflow.md`、`database/README.md`、`web/README.md`、`docs/superpowers/specs/2026-12-23-overtime-design.md`（併入「規格補充」）

- [ ] **Step 1:** 更新文件；§2.5 寫入設計文件第 8.6 節的按鈕清單，`database/README.md` 寫明套用與回復順序。
- [ ] **Step 2:** 在 `wjcch_db_test` 建立合成同仁、主管、班表與打卡，以瀏覽器走完：申請、超過上限、兩關簽核與院級知會、認列、缺卡與補打卡、退回重送、身分切換。檢查 1280px、375px、320px、200% 文字、鍵盤與減少動態效果，主控台與伺服器沒有錯誤。截圖逐項對照 Task 1 確認的圖，有差異先提出。完成後清除合成資料。
- [ ] **Step 3:** 以 300 件加班的合成資料量測 `hr.my_overtime_requests` 的 `overtimes` 與 `hr.attendance_month`，單次在 0.3 秒內。
- [ ] **Step 4:** 審查整個變更，修正問題後重跑全部資料庫測試與網頁測試、型別檢查、建置。
- [ ] **Step 5:** 測試庫執行回復腳本後，以 `scripts/hr-db.ps1 migrate -Test` 套用並寫入 journal。
- [ ] **Step 6:** 把 `hr.overtime_start_date` 設為上線當天，向使用者說明。確認正式環境 7 個被取代函式的內容仍與 migration 的基礎相同；不同時停止並更新 migration。套用到 Supabase `wjcch` 的 schema `hr`，寫入 journal，核對兩邊函式 md5、限制條件、角色權限，以及既有案件筆數與狀態不變。
- [ ] **Step 7:** 提交 `web/` 與文件，推送 `main`，確認 Vercel 部署完成且 `/overtime`、`/approvals`、`/corrections`、`/attendance` 正常。
- [ ] **Step 8:** 回報套用的資料庫異動、測試結果、使用的 Modern Web Guidance 指引與 UI SDK 文件，交付驗收。
