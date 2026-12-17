# 調班與代班人（請假/調班第二步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 員工在「請假/調班」頁可以和同仁調班，或在整班請假時指定代班人。對象同仁先在「待我確認」同意，再走主管逐級簽核。最後一關核准時，系統產生涉及單位月份的新生效班表，舊版保留為「已取代」。班表頁標示由申請產生的那幾天，並可開啟案件。主管簽核的案件明細顯示涉及人員的當月工時與核准後的變動。

**Architecture:**
- 共用簽核案件加上 `shift_swap` 類型，以及位在第 1 關的「確認」關卡。`hr.approval_case_open` 多一個選填的確認人參數，主管關卡往後一格。
- 調班內容存在新表 `hr.shift_swap`，代班存在 `hr.leave_request` 的代班人欄位。兩者都保存送出當時涉及班次的快照。
- 最後一關核准後，`hr.roster_case_apply` 以快照比對目前的生效班表，並檢查時段重疊與修改中的班表。檢查通過後，對每個「單位＋月份」複製生效版本、套上變更、設為新的生效版本；不通過時以 SQLSTATE `P7104` 回 409，案件維持簽核中。
- 網頁沿用第一步的 `/api/leave`、`/leave`、`/approvals?type=leave`，另加調班表單、代班人選擇、待我確認，以及班表頁的來源標示。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16、React 19、UI SDK（`dialog`、`radio`、`combobox`、`select`、`field`、`textarea`、`button`）、lucide、node:test

**Spec:** `docs/superpowers/specs/2026-12-11-leave-and-shift-swap-design.md`。本計畫涵蓋：
- 第 5 節的代班人與調班。
- 第 7 節的確認關與產生新班表。
- 第 9–10 節的調班、代班與待我確認。
- 第 13 節。
- 第 14 節第二步 migration。
- 第 15 節第 2 步。

第一步（請假）已在 2026-12-16 驗收通過：commit 07b8ed3、30d210d、6d3a801，migration `20261211200000_add_leave_requests`。

## 設計決定（使用者 2026-12-17 確認）

以下幾點是 spec 沒有寫死、或依現行資料結構必須調整的地方，使用者已於 2026-12-17 回覆「照計畫做」。第 6 點是同日新增的需求；每月累積工時的機制之後另案開發。

1. **代班人那天必須是休假日。** 班表每人每天只有一筆（`roster_day` 以版本、員工、日期唯一），無法在同一天再「加一班」。代班後，代班人那天改成申請人那一班（班別、時段原樣複製）。spec 的「和自己當天的班沒有時間重疊」改為檢查和前一天、後一天的班不重疊。
2. **調班＝兩人在 X、Y 兩天的班互換。**
   - X 與 Y 是同一天時，兩人當天都要上班，互換班別。
   - X 與 Y 不同天時，A 在 X 上班、B 在 X 休假；B 在 Y 上班、A 在 Y 休假。核准後 B 上 A 在 X 的班，A 上 B 在 Y 的班，各自原本的休假換到對方的日子。
   - 備註留在本人那天，不隨班互換。
3. **只在涉及的人有修改中的班表時才擋核准。** 現行班表規則下，某人的月份一旦有已生效班表，就不能再為他存草稿（`hr.roster_draft_save` 回 409）。新版班表核准時，只會帶入版本外其他人的目前生效班表（`hr.roster_unit_carry_effective`）。因此只有涉及的人在該月有草稿或簽核中的班表，之後才可能蓋掉這次調班。spec 原文是整個單位月份有修改中的版本就擋，但這樣同單位任何一人的草稿都會讓整月的調班無法核准，所以改為只擋涉及的人。擋下時的訊息照 spec：「班表修改中，請待班表簽核完成後再處理。」
4. **班表頁的「版本資訊」改為標示在當天。** 現有班表頁沒有任何版本資訊。改為在被調班或代班改過的那一天顯示「調班」或「代班」標籤，當日明細寫「由請假/調班申請產生」。
   - 申請人、對象同仁看到的連結開 `/leave?case=`。
   - 處理過這件的主管看到的連結開 `/approvals?type=leave&case=`。
   - 其他人只看到標籤，沒有連結。
5. **代班人看不到請假的假別與原因。** 代班人在待我確認與案件明細只看到申請人、日期、班次與簽核進度，看不到假別、請假說明、補申請原因與特休餘額。
6. **主管簽核的案件明細顯示當月工時與核准後的變動。** 請假、調班、代班都適用，包含第一步已上線的請假。
   - **工時**＝已生效班表的排定工時，算法同班表頁「月結時數」的工作時數：跨月班次按實際時間分月。再扣除已核准的請假時數。
   - **每一列**是一個人的一個月份：核准前工時、核准後工時與變動，另列排定工時與請假時數。
     - 請假：申請人那幾個月的請假增加，工時減少。
     - 代班：代班人那個月的排定工時增加。
     - 調班：兩人在 X、Y 所在月份的排定工時各自增減。
   - **已處理的案件**也以「不含本件」為核准前、「含本件」為核准後計算。
   - **只有路徑上的主管**（簽核或知會關卡）看得到；申請人、對象同仁與代班人的明細不顯示。
   - 加給時數不列入，留待之後的每月累積工時機制。

## Global Constraints

- **環境與 schema**：只異動 schema `hr`。先套用 `wjcch_db_test`（Docker 容器 `wjcch`），驗證後套用 Supabase `tbulauezaixdjzdcqsem`，並以 `db_owner` 寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`，checksum 為檔案的 sha256）。
  - 套用後逐一比對新函式與被取代函式的 `md5(pg_get_functiondef(...))`，必須與本機一致。
  - 正式環境以 MCP `apply_migration`、`execute_sql` 操作，不使用找到的資料庫密碼直連。
- **migration 檔案**：`database/migrations/20261216120000_add_shift_swaps.sql`。執行時若已有更晚的 migration，改用比最新者晚的時間戳。以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾。
- **被取代的函式**：一律複製目前最新的定義再修改。開工與套用正式環境前，都以 `grep -l "FUNCTION hr.<名稱>(" database/migrations/*.sql | tail -1` 確認沒有更新的版本。目前的來源：

  | 函式 | 來源 migration |
  |---|---|
  | `hr.approval_case_open`、`hr.approval_case_review`、`hr.approval_case_view`、`hr.roster_review_access` | `20261210220000_add_punch_corrections.sql` |
  | `hr.approval_case_request`、`hr.leave_request_request`、`hr.leave_request_detail`、`hr.leave_request_card`、`hr.admin_identity_switch_request` | `20261211200000_add_leave_requests.sql` |
  | `hr.roster_workspace_draft` | `20261204165015_add_roster_unit_view.sql` |

- **時間**：以台北時間計，「今天」＝ `(statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date`。
- **期限**：調班的 X、Y 與代班那一班的日期都不能早於今天，沒有補申請。核准時不再檢查期限，對象或主管晚於當天處理仍照常套用。
- **代班人**：
  - 只能用在整班請假，且請假只涵蓋一個上班班次。
  - 不能是本人，必須在職（`employment_status = 'active'`）。
  - 那天在已生效班表上是休假日。
  - 接下那一班後，和自己前一天、後一天的班不重疊。
- **調班**：
  - X、Y 兩天，兩人都要有已生效班表，B 必須在職、不是本人。
  - 上班與休假的組合依「待使用者確認的設計決定」第 2 點。
  - 互換後，兩人在 min(X,Y) − 1 到 max(X,Y) + 1 之間不同日的時段不重疊。
  - 送出時，換出去的班不能有簽核中或已核准的請假或補打卡。
- **同時處理中的案件**：同一人同一天只能出現在一件簽核中的調班或代班。被調出或被代的班也不能再單獨請假。
- **確認關**：
  - 第 1 關，`action = 'confirm'`，關卡人為對象同仁，`department_ids` 為對象的所屬單位（只供顯示，不增設主管關卡）。
  - 同意後才輪到第 2 關的主管。不同意要填原因 1–500 字，案件結束，狀態 `rejected`。
  - 申請人只能在任何人處理（包含確認）前取回。
- **狀態文字**：
  - 案件：簽核中、已核准、已退回、已駁回、已取回。被不同意的案件顯示「對方不同意」。
  - 確認關：待確認、已同意、不同意。
- **錯誤格式**：沿用 `{ status, error }`，代碼為 401 未登入、403 權限、404 找不到、409 狀態已變、422 輸入有誤、503 暫時無法處理。核准時的班表問題一律回 409，案件維持簽核中。
- **按鈕顏色**（§16）：
  - 藍色：新增申請、送出申請、同意、核准、修改後重新送出。
  - 灰藍：上個月、下個月、查看、取消、取回、退回。
  - 紅色：不同意、駁回。
- **表單**：說明只放 placeholder，必填以星號標示，輸入時即時檢查。不加「（必填）」，不疊標題。
- **介面**：依 AGENTS.md，先查 Modern Web Guidance、使用 UI SDK、行動優先、視覺比照全院行事曆、動效用 GSAP 並支援減少動態效果。
- **共用檔案**：`web/app/approvals/page.tsx`、`web/lib/roster-approval.ts`、`web/components/roster-approval-actions.tsx`、`web/components/roster-overview.tsx`、文件可能有其他工作階段的修改。提交時只暫存本計畫的區塊，不 stash、不切分支。
- **資料**：migration 不寫入任何資料，測試資料只在 `wjcch_db_test` 的隔離交易中建立。

## Review Focus

- 確認關還在等待時，第 2 關主管以網址直接開案件或送出核准：看不到案件，核准得到 409「對象同仁尚未確認。」。
- 跨午夜的大夜班（22:00–次日 06:00）調給隔天 05:00 就要上班的人：試算與送出都得到 422「交換後會和前後一天的班重疊。」。
- 兩件申請同時指定同一位代班人、同一天：只有一件能送出，另一件得到 409「這天已有處理中的調班或代班。」。
- 同單位另一位同仁的班表草稿還在修改：調班照常核准。涉及的人自己有草稿或簽核中的班表時，核准得到 409，案件維持簽核中，班表沒有新版本。
- 身分切換代表對象按「同意」：處理紀錄記下實際操作的管理者。若切換已變更，得到 409「驗收身分已變更」，不以管理者本人身分確認。

---

## 資料庫異動清單（migration `add_shift_swaps`）

目標環境依序為本機 `wjcch_db_test` 與正式環境 Supabase `wjcch`（`tbulauezaixdjzdcqsem`），只有 schema `hr`。migration 不新增、回填、修正或刪除任何資料列。

| # | 異動 | 內容與原因 | 影響範圍 | 驗證 | 回復 |
|---|---|---|---|---|---|
| 1 | 修改限制 `hr.approval_case.approval_case_case_type_check` | 類型加上 `shift_swap` | 共用案件表，既有類型不變 | 既有補打卡、個人資料、請假測試照常通過 | 改回 `('punch_correction', 'profile_change', 'leave')`（須先無 `shift_swap` 案件） |
| 2 | 修改限制 `hr.approval_case_step` 的動作與狀態，新增 `approval_case_step_confirm_check` | 動作加上 `confirm`，狀態加上 `confirmed`、`declined`。新限制規定確認關只在第 1 關、一定有關卡人、狀態只能是 `waiting`/`confirmed`/`declined`；`confirmed`/`declined` 只用於確認關 | 共用關卡表，既有案件不變 | 測試確認流程與既有類型的關卡 | 刪除新限制、改回原限制（須先刪除確認關，見回復腳本） |
| 3 | 修改限制 `hr.approval_case_event.approval_case_event_action_check` | 動作加上 `confirm`、`decline`（spec 未列，處理紀錄需要） | 共用處理紀錄 | 測試同意、不同意的紀錄 | 改回原限制（須先刪除這兩種紀錄） |
| 4 | 新增資料表 `hr.shift_swap` | 調班內容：案件、申請人與日期 X、對象與日期 Y、送出當時兩人兩天的班次快照、說明（最多 200 字）。另建兩個索引、啟用 RLS | 新表 | 資料庫測試逐項驗證限制 | `DROP TABLE` |
| 5 | 修改 `hr.leave_request` | 刪除限制 `leave_request_substitute_employee_id_check`。新增欄位 `substitute_days jsonb` 存兩人那天的快照，並新增三個限制：不可是本人、代班人與快照同時有或同時沒有、有代班人時只涵蓋一個整班。另建部分索引 `ix_leave_request_substitute` | 請假，既有資料的代班人都是空值 | 測試限制與既有請假 | 刪除新索引、限制與欄位，加回原限制（須先清空代班人） |
| 6 | 新增欄位 `hr.roster_version.source_case_id` | 由哪件請假/調班案件產生的版本，可為空。外鍵到 `hr.approval_case`，限制只有 `effective`/`superseded` 版本可填。另建部分索引 | 班表版本，既有版本為空 | 測試既有班表送出、彙整、生效不受影響 | `DROP COLUMN`（產生的版本保留） |
| 7 | 新增班表函式 `hr.roster_effective_day`、`hr.roster_case_overlap`、`hr.roster_case_busy`、`hr.roster_case_changes`、`hr.roster_case_apply` | 讀某人某天的生效班表快照；檢查重疊與處理中的案件；核准時比對快照、產生新生效版本 | 班表版本 | 測試同單位、跨單位、跨月、同一天互換、班表已異動、會重疊、修改中的班表、自訂時段 | `DROP FUNCTION` |
| 8 | 取代函式 `hr.approval_case_open` | 先刪除 4 個參數的版本，再建立多一個 `p_confirmer integer DEFAULT NULL` 的版本。有確認人時建立第 1 關確認關，主管關卡往後一格。既有 4 個參數的呼叫不變（spec 未列） | 共用簽核，補打卡、個人資料、請假送出 | 既有測試全數通過；測試確認關 | 刪除新版、以取代前內容重建 4 個參數的版本 |
| 9 | 取代函式 `hr.approval_case_review`、`hr.approval_case_view` | 加入 `confirm`、`decline`。確認關等待中時主管不能處理；有同意紀錄後不能取回；明細加上 `canConfirm`、`canDecline`，對象同仁可查看 | 共用簽核 | 測試確認流程；補打卡、個人資料行為不變 | 以取代前內容重建 |
| 10 | 取代函式 `hr.approval_case_request` | 「請假/調班」分頁的待簽與件數納入 `shift_swap`；待簽排除確認關還在等待的案件；最後核准時對調班與代班呼叫 #7 的套用（spec 未列） | 主管簽核 | 測試調班、代班的簽核；請假、補打卡、個人資料行為不變 | 以取代前內容重建 |
| 11 | 取代函式 `hr.roster_review_access` | 確認關還在等待時，後面的主管不因這件看到「主管簽核」入口；只有確認關的人不會看到入口 | 首頁卡片 | 測試只有待確認的人看不到主管簽核 | 以取代前內容重建 |
| 12 | 新增函式 `hr.shift_swap_plan`、`hr.substitute_plan`、`hr.shift_swap_request`、`hr.shift_swap_detail`、`hr.shift_swap_card`；取代 `hr.leave_request_request`、`hr.leave_request_detail`、`hr.leave_request_card` | 調班的試算、同仁清單、可換日期、送出、同意、不同意、待我確認清單、卡片與明細；請假加上代班人 | 請假/調班 | 測試期限、對象資格、重疊、處理中的案件、並發送出、代班人看不到假別 | 刪除新函式、以取代前內容重建 |
| 13 | 取代函式 `hr.roster_workspace_draft` | 已生效的日子加上 `source`，標示由哪件調班或代班產生（spec #10） | 班表頁、班表總覽 | 測試既有欄位不變、來源標示 | 以取代前內容重建 |
| 14 | 取代函式 `hr.admin_identity_switch_request` | 加入調班的讀取，以及送出、同意、不同意的寫入，以驗收對象執行並記錄切換 | 身分切換 | 測試切換後的申請與確認、原有動作不變 | 以取代前內容重建 |
| 15 | 權限設定 | 新表與 #7、#8、#12、#16 的函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot`。網頁仍只透過 `hr.my_leave_requests`、`hr.my_approval_cases` 與身分切換入口存取 | 只有網頁伺服器透過入口函式存取 | 測試各角色不能直接讀寫 | `REVOKE` 隨物件刪除 |
| 16 | 新增函式 `hr.employee_month_minutes`、`hr.case_month_hours`；#12 的請假與調班明細加上 `hours` | 某人某月的排定工時與已核准請假時數；案件對涉及的人、月份造成的工時變動（設計決定第 6 點，spec 未列） | 主管簽核的請假/調班明細 | 測試整班與部分請假、跨月大夜班、調班與代班的增減、已核准案件、可查看的人 | `DROP FUNCTION`；明細函式隨 #12 回復 |

**回復腳本** `database/tools/rollback-shift-swaps.sql`：
- 執行方式：先切回不含調班的網頁部署，再以 `psql -1` 執行。
- 步驟：
  1. 刪除 `shift_swap` 案件的處理紀錄、關卡、內容與案件列。
  2. 刪除請假案件的確認關與同意、不同意紀錄。主管關卡維持從第 2 關起的編號，舊版函式依關卡順序處理，不受影響。
  3. 清空代班人。
  4. 還原 #1–#6 的資料表與限制。
  5. 以取代前內容重建 #8–#14，刪除新函式。
  6. 刪除 journal 列。
- 已因調班或代班產生的班表版本保留，不自動還原班表；需要還原時另列清單，經同意後處理。
- 檔頭註明會刪除的資料，需要保存時先匯出。

---

### Task 1: 確認關（共用簽核）

**Files:**
- Create: `database/migrations/20261216120000_add_shift_swaps.sql`（本任務寫入異動 #1–#3、#8、#9、#11 與 #10 的待簽篩選，後續任務續寫同一檔）
- Create: `database/tests/test_shift_swaps.py`

**Interfaces:**
- Consumes: `test_punch_corrections.Org`、`review`、`steps`、`events`、`state`、`view`；`test_employee_maintenance.isolated_db`。
- Produces:
  - `hr.approval_case_open(p_employee integer, p_case_type text, p_previous bigint, p_switch bigint, p_confirmer integer DEFAULT NULL) RETURNS bigint`。
    - 有 `p_confirmer` 時寫入第 1 關 `(employee_id = p_confirmer, department_ids = ARRAY[對象的 department_id], action = 'confirm')`，主管關卡從第 2 關起。
    - 對象沒有所屬單位時 `RAISE P7101`「對象同仁尚未設定所屬單位。」。
  - `hr.approval_case_review(...)` 簽章不變，`p_action` 多 `confirm`、`decline`：
    - 兩者只限確認關等待中、關卡人本人、位置 1。
    - 不是關卡人回 403「只有對象同仁可以確認。」，關卡已處理回 409「案件已處理，請重新載入。」，對象已不在職回 409「對象同仁已不在職，請取回申請。」。
    - `confirm`：關卡改 `confirmed`、寫入紀錄 `confirm`，回 `{caseId, effective: false}`。
    - `decline`：原因 1–500 字，否則 422「請填寫不同意的原因，最多 500 字。」。關卡改 `declined`，案件 `rejected` 並結案，紀錄 `decline` 帶原因。
    - `approve`/`return`/`reject` 在確認關等待中回 409「對象同仁尚未確認。」。
    - `withdraw` 在已有 `approve` 或 `confirm` 紀錄時回 409「案件已有簽核動作，無法取回。」。
  - `hr.approval_case_view`：
    - 目前關卡為第一個等待中的 `approve` 或 `confirm`。
    - 確認關的對象可查看該案件，後面的主管在輪到前看不到。
    - `canReview`/`canReturn`/`canReject` 在確認關時為 false。
    - 新增 `canConfirm`、`canDecline`（對象本人且確認關等待中）。
    - `canWithdraw` 同時排除 `confirm` 紀錄。
  - `hr.roster_review_access`：判斷「前面沒有等待中的關卡」時，把 `confirm` 也算進去。
  - `hr.approval_case_request` 的 `approvalInbox`：同上，前面有等待中的確認關時不列入待簽。

- [ ] **Step 1: 寫失敗的測試**（測試以 `approval_case_open(..., 'leave', NULL, NULL, 對象)` 直接開案）
  - `test_confirm_step_comes_first`：關卡依序為 `(1, 對象, confirm, waiting)`、`(2, 單位主管, approve, waiting)`、…；對象的 `view` 有 `canConfirm` 為 true、`canReview` 為 false；第 2 關主管的 `view` 為 NULL、待簽清單為空。
  - `test_managers_wait_for_confirmation`：第 2 關 `approve` → 409「對象同仁尚未確認。」；對象 `confirm` 後關卡 1 為 `confirmed`、紀錄有 `confirm`（position 1），主管的待簽清單出現這件；申請人此時取回 → 409。
  - `test_decline_closes_the_case`：沒有原因 → 422；有原因 → 案件 `rejected` 並有 `closed_at`，關卡 1 為 `declined`，紀錄 `decline` 帶原因，主管從未出現在待簽清單。
  - `test_only_the_target_confirms`：申請人、主管 `confirm` → 403；確認後再 `confirm` → 409；對象離職後 `confirm` → 409「對象同仁已不在職，請取回申請。」。
  - `test_withdraw_before_confirmation`：對象尚未處理時申請人取回 → `withdrawn`。
  - `test_review_access_ignores_confirm_steps`：沒有任何主管指派、只有等待中確認關的同仁 → `hr.roster_review_access` 為 false，同意後仍為 false。另把第 2 關的關卡人直接改成一位沒有主管指派的同仁 → 確認前為 false、確認後為 true。
  - `test_confirm_constraints`：直接寫入第 2 關的 `confirm` 關卡、`approve` 關卡設為 `confirmed`、沒有關卡人的 `confirm` 關卡，各自被限制擋下。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：寫入異動 #1–#3、#8（`DROP FUNCTION hr.approval_case_open(integer, text, bigint, bigint)` 後建立新版）、#9、#11，以及 #10 的待簽篩選（此時 `approval_case_request` 其餘內容照舊）。
- [ ] **Step 4**：重新套用測試庫後 `.\scripts\hr-db.ps1 verify`，新測試與既有測試全數通過。

### Task 2: 生效班表快照與產生新版本

**Files:**
- Modify: `database/migrations/20261216120000_add_shift_swaps.sql`（異動 #6、#7）
- Modify: `database/tests/test_shift_swaps.py`

**Interfaces:**
- Consumes: `test_my_attendance.Ward`（`version`、`shift`、`day_shift`、`preset`）、`at`。
- Produces:
  - **快照** `hr.roster_effective_day(p_employee integer, p_date date) RETURNS jsonb`：
    - 某人某天的生效班表，取所有單位中最新的生效版本，順序同 `hr.attendance_shifts`：`effective_at DESC, version_id DESC`。沒有時回 NULL。
    - 格式為 `{employeeId, date, versionId (text), departmentId, monthStart, kind, code, name, shiftTypeId, shiftTypeVersionId, segments: [{start, end}]}`；`segments` 來自 `hr.roster_day_segments`，依開始時間排序。
    - **比對內容**指 `kind`、`code`、`shiftTypeId`、`shiftTypeVersionId`、`segments`。
  - **變更** `{employeeId, date, before: 快照, after: 快照}`，只有 `after` 的比對內容與 `name` 會寫入。
  - `hr.roster_case_overlap(p_changes jsonb) RETURNS boolean`：對變更涉及的每一人，取他在 min(date) − 1 到 max(date) + 1 每一天的時段，有變更的日子改用 `after`。不同日期的任兩段時段重疊時為 true。
  - `hr.roster_case_apply(p_case bigint, p_actor integer, p_changes jsonb) RETURNS void`。發生問題時 `RAISE` SQLSTATE `P7104`，訊息依下列順序檢查：
    - 先以 `pg_advisory_xact_lock(7101, 員工)` 依員工編號由小到大鎖定涉及的人，再 `pg_advisory_xact_lock(8292, 1)`。後者與班表送出、彙整、生效使用同一把鎖。
    - 涉及的人在變更日期所在月份，有任何單位的 `draft`/`submitted` 版本含他的班 →「班表修改中，請待班表簽核完成後再處理。」
    - 任一變更的 `before` 與目前 `hr.roster_effective_day` 的比對內容不同 →「班表已異動，請退回申請人。」
    - `hr.roster_case_overlap` 為 true →「調班後會有時段重疊，請退回申請人。」
  - **產生版本**：依 `before.versionId` 所屬的 `(department_id, month_start)` 分組，同單位同月合成一個新版本。每組依序：
    1. 鎖定舊生效版本 `FOR UPDATE`，並改為 `superseded`。
    2. 新增版本 `version_no = 該單位月份最大值 + 1`、`status = 'effective'`、`effective_at = statement_timestamp()`、`updated_by_employee_id = p_actor`、`source_case_id = p_case`。
    3. `hr.roster_copy_version_days(舊, 新, '{}')`。
    4. 把變更那幾天的 `day_kind`、`shift_code`、`shift_type_id`、`shift_type_version_id` 改成 `after`。原本的自訂時段刪掉；`after.shiftTypeVersionId` 為 NULL 時依 `after.segments` 寫入自訂時段。`note` 不動。
  - 欄位 `hr.roster_version.source_case_id bigint REFERENCES hr.approval_case(case_id)`，加上 `CHECK (source_case_id IS NULL OR status IN ('effective', 'superseded'))` 與索引 `ix_roster_version_source_case (source_case_id) WHERE source_case_id IS NOT NULL`。

- [ ] **Step 1: 寫失敗的測試**（變更直接以 `roster_effective_day` 的結果組成）
  - `test_effective_day_snapshot`：預設班別回傳 `shiftTypeVersionId` 與兩段時段；自訂時段回傳 `shiftTypeVersionId` 為 NULL 與原時段；同一人在兩個單位都有生效版本時取 `effective_at` 較晚者；沒有班表回 NULL。
  - `test_apply_exchanges_within_one_unit`：同單位兩人同一天互換。結果應為：
    - 多一個 `version_no` 加一、`effective`、`source_case_id` 為該案的版本。
    - 舊版為 `superseded`，內容不變。
    - 新版筆數與舊版相同，兩人的班互換，備註留在原人。
    - 其他人與其他天的內容與舊版相同。
  - `test_apply_spans_units_and_months`：A 在單位甲、B 在單位乙，X 在本月、Y 在下個月 → 產生四個新版本，分別是甲本月、乙本月、甲下月、乙下月。另測同單位同月的兩個變更只產生一個版本。
  - `test_apply_refuses_a_changed_roster`：`before` 與目前不同 → `P7104`「班表已異動，請退回申請人。」，沒有新版本，舊版仍為 `effective`。
  - `test_apply_refuses_overlap`：22:00–次日 06:00 的班換給隔天有 05:00 開始的班的人 → `P7104`「調班後會有時段重疊，請退回申請人。」。
  - `test_apply_waits_for_involved_drafts`：涉及的人在該月另一單位有 `submitted` 版本 → `P7104`「班表修改中，請待班表簽核完成後再處理。」。同單位另一人的 `draft` 不擋；之後那份草稿以 `hr.roster_unit_carry_effective` 生效時，調班的內容保留。
  - `test_source_case_column`：`draft` 版本填 `source_case_id` 被限制擋下。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：寫入 #6 與 `roster_effective_day`、`roster_case_overlap`、`roster_case_apply`。
- [ ] **Step 4**：重新套用測試庫後 `.\scripts\hr-db.ps1 verify` 全數通過。

### Task 3: 調班與代班的申請、確認

**Files:**
- Modify: `database/migrations/20261216120000_add_shift_swaps.sql`（異動 #4、#5、#7 的 `roster_case_busy`/`roster_case_changes`、#12）
- Modify: `database/tests/test_shift_swaps.py`

**Interfaces:**
- Consumes: Task 1 的 `approval_case_open(..., p_confirmer)`、`approval_case_review(..., 'confirm'|'decline', 1, ...)`；Task 2 的快照、變更、`roster_case_overlap`。
- Produces:
  - **調班內容表** `hr.shift_swap`：
    - 欄位：`case_id bigint PK → approval_case`、`employee_id integer NOT NULL → employee`、`work_date date NOT NULL`、`target_employee_id integer NOT NULL → employee`、`target_date date NOT NULL`、`days jsonb NOT NULL CHECK (jsonb_typeof(days) = 'array')`、`reason text CHECK (char_length(reason) BETWEEN 1 AND 200)`。
    - 限制：`CHECK (target_employee_id <> employee_id)`。
    - 索引：`(employee_id, work_date)`、`(target_employee_id, target_date)`。啟用 RLS。
    - `days` 是 A、B 在 X、Y 的快照，X＝Y 時 2 筆，否則 4 筆。
  - **請假表的代班欄位** `hr.leave_request`：
    - `substitute_days jsonb`，內容為申請人與代班人當天的快照。
    - `CHECK (substitute_employee_id <> employee_id)`。
    - `CHECK ((substitute_employee_id IS NULL) = (substitute_days IS NULL))`。
    - `CHECK (substitute_employee_id IS NULL OR (jsonb_array_length(shifts) = 1 AND shifts->0->>'whole' = 'true'))`。
    - 索引 `ix_leave_request_substitute (substitute_employee_id) WHERE substitute_employee_id IS NOT NULL`。
  - **試算** `hr.shift_swap_plan(p_employee integer, p_date date, p_target integer, p_target_date date) RETURNS jsonb`：回 `{days, changes, problem}`，`problem` 為 NULL 或下列第一個不符的訊息：
    - 「調班日期不能早於今天。」
    - 「不能和自己調班。」
    - 「找不到可調班的在職同仁。」
    - 「這天沒有已生效的班表。」
    - 「對象這天沒有已生效的班表。」
    - 「這天沒有上班，不能調出。」
    - 「對象這天沒有上班，不能換。」
    - 「對象在你的調班日已有班，只能選同一天互換。」
    - 「你在對象的日期已有班，只能選同一天互換。」
    - 「這班已有請假或補打卡申請，不能調班。」
    - 「交換後會和前後一天的班重疊。」
  - **代班試算** `hr.substitute_plan(p_employee integer, p_shift jsonb, p_substitute integer) RETURNS jsonb`：`p_shift` 為 `leave_quote` 唯一的那一班。回 `{days, changes, problem}`：
    - 訊息：「代班的班次不能早於今天。」「不能指定自己為代班人。」「找不到可代班的在職同仁。」「代班人這天沒有已生效的班表。」「代班人這天已有班，不能代班。」「代班後會和代班人前後一天的班重疊。」
    - `changes` 只有代班人那天：`after` 為申請人那天的比對內容與班名。
  - **處理中的案件** `hr.roster_case_busy(p_employees integer[], p_dates date[], p_except bigint) RETURNS boolean`：簽核中的調班（任一人、任一天）或有代班人的請假（申請人或代班人、那一班的日期），且不是 `p_except`。
  - **案件的變更** `hr.roster_case_changes(p_case bigint) RETURNS jsonb`：
    - 調班：每個日期把兩人的快照互換為 `after`。
    - 代班：代班人那天的 `after` 為申請人那天的內容。
    - 不是調班、也沒有代班人時回 `'[]'`。
  - **調班操作** `hr.shift_swap_request(p_actor integer, p_request jsonb, p_switch bigint) RETURNS jsonb`：
    - `swapPeople {date, purpose: "swap"|"substitute"}` → `{people: [{employeeId, name, unit}]}`。列出在職、不是本人、那天有已生效班表的同仁，`substitute` 只列那天休假的人。依單位、員工編號排序，不回傳班表內容。日期早於今天回 422。
    - `swapDates {date, targetId}` → `{mine: 日標籤, dates: [{date, day: 日標籤}]}`。列出今天到 X 次月月底之間對象有上班、且符合第 2 點組合的日期。
      - **日標籤** `{kind, code, name, start, end}`，`start`/`end` 為第一段開始、最後一段結束。
    - `swapQuote {date, targetId, targetDate}` → `{changes: [{employee: 姓名, date, before: 日標籤, after: 日標籤}], problem}`，同時檢查 `roster_case_busy`。
    - `swapSubmit {date, targetId, targetDate, reason?, previousCaseId?}`：
      - 依員工編號由小到大取得兩人的 `pg_advisory_xact_lock(7101, …)`。
      - 再檢查 `shift_swap_plan` 與 `roster_case_busy`（409「這天已有處理中的調班或代班。」）。
      - 說明最多 200 字。退回案件的規則同請假，類型為 `shift_swap`。
      - 以 `approval_case_open(p_actor, 'shift_swap', previous, p_switch, targetId)` 開案並寫入 `shift_swap`，回 `{caseId}`。
    - `swapConfirm {caseId}`、`swapDecline {caseId, reason}`：以 `approval_case_review(p_actor, caseId, 'confirm'|'decline', 1, reason, NULL, p_switch)` 處理。案件不存在或不是對象回 404「找不到這件待確認的申請。」。
  - **取代 `hr.leave_request_request`**：
    - `swap*` 動作交給 `hr.shift_swap_request`。
    - `leaveQuote`、`leaveSubmit` 接受 `substituteId`。`leaveQuote` 多回 `substitute: {changes, problem} | null`。
    - 送出有代班人的請假時：
      - 要求 `shifts` 只有一班且 `whole`，否則 422「只有整班請假可以指定代班人。」或「指定代班人時，請假範圍只能涵蓋一個班次。」。
      - 依員工編號鎖兩人，檢查 `substitute_plan` 與 `roster_case_busy`，寫入 `substitute_days`，開案時帶確認人。
    - 有代班人時不適用 7 天補申請（`substitute_plan` 已要求不早於今天）。
    - 一般請假涵蓋的班若 `roster_case_busy` → 409「這班已有處理中的調班或代班申請。」。
    - `leaves` 的變更：
      - `applications` 的每一筆加上 `kind: "leave"|"swap"` 與 `declined`（有 `decline` 紀錄）。
      - 請假列加 `substitute`（姓名或 null）。
      - 調班列為 `{kind: "swap", caseId, date, targetDate, target, status, assignee, submittedAt, blockReason, declined}`，X 或 Y 落在該月即列入。
      - `assignee` 取第一個等待中的 `approve` 或 `confirm` 關卡人。
      - 新增 `confirmations: [{caseId, kind: "swap"|"substitute", applicant: {name, unit}, submittedAt, reason, changes}]`。這是等我確認的案件，`reason` 只有調班才有。
    - `leaveWithdraw`、`leaveCase` 接受 `shift_swap` 案件，明細改用 `hr.shift_swap_detail`。
  - **取代 `hr.leave_request_detail`**：
    - 加 `leave.substitute: {name, unit, changes} | null`。
    - 檢視者是代班人、且不是申請人或主管關卡人時，`type`、`reason`、`lateReason`、`annual` 為 null。
  - **新增 `hr.shift_swap_detail(p_actor, p_case)`**：回 `approval_case_view` 加上 `swap: {date, targetDate, target: {employeeId, name, unit}, reason, changes}`。
  - **卡片**：
    - 新增 `hr.shift_swap_card(p_case)`：`{kind: "swap", caseId, applicant, employeeNo, unit, date, targetDate, target, submittedAt, closedAt, status, blockReason}`。
    - 取代 `hr.leave_request_card`：加 `kind: "leave"`、`substitute`。

- [ ] **Step 1: 寫失敗的測試**（以 `hr.leave_request_request` 送出，日期用今天與之後幾天）
  - `test_swap_plan_rules`：逐一觸發上列 11 個訊息。每次只改一個條件，其餘條件都成立；重疊以 22:00–次日 06:00 的班換給隔天 05:00 上班的人觸發。
  - `test_swap_people_and_dates`：
    - `swapPeople` 不含本人、離職者、那天沒有班表的人；`substitute` 只含那天休假的人；昨天的日期回 422。
    - `swapDates` 在兩人 X 都上班時包含 X。B 在 X 休假時，列出 B 上班且 A 休假的日期，不含 B 也休假的日子。
  - `test_swap_submit_and_confirm`：
    - 送出後 `shift_swap.days` 有 4 筆快照，關卡 1 為 B 的確認關。
    - B 的 `leaves.confirmations` 有這件，含 4 筆 `changes`。
    - B 同意後 A 的清單 `assignee` 從 B 變成第 2 關主管。
    - 另一件 B 不同意後，A 的清單顯示 `declined` 為 true、狀態 `rejected`。
  - `test_substitute_rules`：
    - 部分請假帶代班人 → 422；跨兩班帶代班人 → 422。
    - 指定自己、代班人當天有班、代班後重疊、昨天的班 → 各自的訊息。
    - 成功時 `substitute_days` 有 2 筆，`leaveQuote` 帶 `substituteId` 回傳 1 筆 `changes`。
  - `test_substitute_sees_no_leave_reason`：代班人的 `confirmations` 與 `leaveCase` 看不到假別、說明、補申請原因與特休；第 2 關主管在輪到後看得到。
  - `test_busy_days_and_leave`：同一人同一天已有簽核中的代班 → 第二件代班、調班都得到 409；那一班單獨請假 → 409「這班已有處理中的調班或代班申請。」；取回後可以送出。
  - `test_concurrent_substitutes`：兩個連線同時以同一位代班人、同一天送出，一件成功、一件 409（做法同第一步的並發送出測試）。
  - `test_swap_resubmit_after_return`：退回後以 `previousCaseId` 重新送出 → 新案件再次有 B 的確認關；同一件不能重送兩次。
  - `test_leave_request_constraints`：直接寫入違反三個新限制的資料列，各自被擋下。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：寫入 #4、#5、`roster_case_busy`、`roster_case_changes` 與 #12。
- [ ] **Step 4**：重新套用測試庫後 `.\scripts\hr-db.ps1 verify` 全數通過。

### Task 4: 核准套用、班表來源、身分切換與權限

**Files:**
- Modify: `database/migrations/20261216120000_add_shift_swaps.sql`（#10 的其餘部分、#13、#14、#15、#16）
- Modify: `database/tests/test_shift_swaps.py`

**Interfaces:**
- Consumes: Task 2 的 `roster_case_apply`；Task 3 的 `roster_case_changes`、`shift_swap_card`、`shift_swap_detail`、`shift_swap_request`。
- Produces:
  - **`hr.approval_case_request`**：
    - `approvalInbox` 的 `type = 'leave'` 列出 `case_type IN ('leave', 'shift_swap')`，卡片依類型使用 `leave_request_card` 或 `shift_swap_card`。
    - `approvalCase` 接受 `shift_swap`。
    - `approvalReview` 對 `leave` 與 `shift_swap` 共用一段：
      1. 先 `approval_case_review`。
      2. 生效時，案件有變更就 `roster_case_apply(case, actor, roster_case_changes(case))`。
      3. 再做原本的特休檢查。
      4. `P7103`、`P7104` 都回 409，交易回到核准前。
  - **`hr.roster_workspace_draft`**：已生效的日子若是某件已核准案件的變更，加上 `source`。
    - 格式：`{caseId (text), kind: "swap"|"substitute", people: [申請人, 對象], reviewers: [關卡狀態為 approved、notified 的關卡人]}`。
    - 同一人同一天有多件時取 `closed_at` 最晚者。
    - 在查詢範圍內一次算出，不逐日呼叫函式。
    - 代班只標代班人那天，申請人那天不標。
  - **`hr.admin_identity_switch_request`**：
    - `swapPeople`、`swapDates`、`swapQuote` 與 `leaves` 等一起以驗收對象讀取。
    - `swapSubmit`、`swapConfirm`、`swapDecline` 加入寫入清單，帶切換編號。
  - **權限**：#15。
  - **當月工時**（#16，設計決定第 6 點）：
    - `hr.employee_month_minutes(p_employee integer, p_month date, p_except bigint) RETURNS jsonb` → `{workMinutes, leaveMinutes}`。
      - 時間窗為台北時間 `p_month` 00:00 到次月 1 日 00:00。
      - `workMinutes`：從 `p_month` 前一天到月底，每天取最新的生效上班班次，各段與時間窗的交集合計。
      - `leaveMinutes`：已核准的請假（不含 `p_except`）與上述時段交集的合計。
    - `hr.case_month_hours(p_case bigint) RETURNS jsonb` → `[{employeeId, employee, month: "YYYY-MM", scheduledBefore, scheduledAfter, leaveBefore, leaveAfter}]`，單位為分鐘，依人員、月份排序。
      - 涉及的人與月份：請假為申請人與請假時段落在的月份；變更（`roster_case_changes`）為每個變更的人與日期所在月份，大夜班跨月時兩個月都列。
      - `leaveBefore` = `employee_month_minutes(..., p_case).leaveMinutes`。`leaveAfter` = `leaveBefore` 加上本件請假與該月時段的交集。
      - 排定工時的變動 = 該人該月每個變更的 `after` 時段減 `before` 時段（都裁切到該月）。
      - 案件未核准時 `scheduledBefore` = 目前排定工時，`scheduledAfter` = `scheduledBefore` + 變動。已核准時 `scheduledAfter` = 目前排定工時，`scheduledBefore` = `scheduledAfter` − 變動。
    - `leave_request_detail`、`shift_swap_detail` 加 `hours`：檢視者在本案有 `approve`、`decide` 或 `notify` 關卡時為 `case_month_hours(case)`，否則為 null。

- [ ] **Step 1: 寫失敗的測試**
  - `test_swap_end_to_end`：A、B 不同單位，X≠Y 且跨月。依序送出、B 同意、各關核准。結果應為：
    - 案件 `approved`，產生四個 `source_case_id` 為此案的版本。
    - `hr.attendance_shifts` 中，B 在 X、A 在 Y 是對方原本的班。
    - `roster_workspace_draft` 在四天有 `source`：`kind` 為 `swap`、`people` 為 `[A, B]`、`reviewers` 含各關主管。
  - `test_substitute_end_to_end`：
    - 請假核准後，代班人那天變成申請人的班；申請人那天仍是原班，打卡判定為整班請假。
    - 只有代班人那天有 `source`，`kind` 為 `substitute`。
  - `test_blocked_approval_keeps_the_case_open`：送出後改動 B 在 X 的生效班表，最後一關核准 → 409「班表已異動，請退回申請人。」。案件仍為 `submitted`，最後一關仍 `waiting`，沒有新版本；之後退回成功。
  - `test_approval_after_the_day_still_applies`：直接寫入 X、Y 為昨天的調班案件與快照（做法同第一步的 `leave_row`），確認後核准 → 照常產生新版本。
  - `test_identity_switch_swaps`：
    - 系統管理者切換為 A 送出調班，再切換為 B 同意。`confirm` 紀錄帶切換編號，明細顯示實際操作者。
    - 切換在途中變更 → 409「驗收身分已變更，請重新載入再操作。」。
  - `test_shift_swap_privileges`：`hr_web_pilot` 不能讀寫 `hr.shift_swap`，不能執行 `hr.shift_swap_request`、`hr.roster_case_apply`、`hr.approval_case_open`；`anon`、`authenticated` 沒有任何權限。
  - `test_existing_roster_reads_unchanged`：沒有調班的單位月份，`roster_workspace_draft` 的輸出與取代前的定義相同（以 `jsonb` 比對）。
  - `test_month_minutes`：
    - 本月兩個 08:00–17:00、中間休息一小時的班 → `workMinutes` 960。
    - 上月最後一天 22:00–次日 06:00 的大夜 → 本月計 360 分鐘，上月計 120 分鐘。
    - 一件已核准 120 分鐘的部分請假 → `leaveMinutes` 120；以 `p_except` 排除它 → 0；簽核中的請假不計。
  - `test_case_month_hours`：
    - 整班請假 480 分鐘的案件，核准前後都是：`scheduledBefore` = `scheduledAfter`，`leaveAfter` − `leaveBefore` = 480。
    - X、Y 同月的調班：A、B 各一列，排定工時的變動為兩班時數差，兩人變動相加為 0。
    - 代班：申請人一列（請假增加）、代班人一列（排定工時增加該班時數）。
    - 同一件核准後重算，四個數字不變。
  - `test_month_hours_visibility`：第 2 關主管在輪到後的明細有 `hours`；申請人、確認對象、代班人的明細 `hours` 為 null。
- [ ] **Step 2**：`.\scripts\hr-db.ps1 verify`，預期新測試 FAIL。
- [ ] **Step 3**：寫入 #10 其餘部分、#13–#16。
- [ ] **Step 4**：重新套用測試庫後 `.\scripts\hr-db.ps1 verify` 全數通過，包含既有班表、補打卡、個人資料、請假測試。

### Task 5: 網頁型別、解析與 API

**Files:**
- Create: `web/lib/shift-swap.ts`、`web/lib/shift-swap.test.ts`
- Modify: `web/lib/leave-request.ts`、`web/lib/leave-request.test.ts`、`web/app/api/leave/route.ts`、`web/lib/roster-approval.ts`、`web/lib/punch-correction.ts`（`CorrectionCase` 加 `canConfirm?`、`canDecline?`）、`web/lib/roster-draft.ts`（`RosterDay` 加 `source?`）

**Interfaces:**
- Consumes: Task 3、4 的 JSON 格式。
- Produces（`web/lib/shift-swap.ts`）：
  - 型別：
    - `DayLabel = { kind: "work" | "off"; code: string | null; name: string | null; start: string | null; end: string | null }`
    - `RosterChange = { employee: string; date: string; before: DayLabel; after: DayLabel }`
    - `SwapPerson = { employeeId: number; name: string; unit: string }`
    - `SwapDates = { mine: DayLabel; dates: { date: string; day: DayLabel }[] }`
    - `SwapQuote = { changes: RosterChange[]; problem: string | null }`
    - `SwapConfirmation = { caseId: string; kind: "swap" | "substitute"; applicant: { name: string; unit: string }; submittedAt: string; reason: string | null; changes: RosterChange[] }`
    - `SwapCase = Omit<CorrectionCase, "type" | "correction"> & { type: "shift_swap"; swap: { date: string; targetDate: string; target: SwapPerson; reason: string | null; changes: RosterChange[] } }`
    - `SwapCard`（同 `shift_swap_card`）
    - `RosterSource = { caseId: string; kind: "swap" | "substitute"; people: number[]; reviewers: number[] }`
    - `MonthHours = { employeeId: number; employee: string; month: string; scheduledBefore: number; scheduledAfter: number; leaveBefore: number; leaveAfter: number }`
  - `monthHoursRow(hours: MonthHours): { before: number; after: number; change: number }`：工時＝排定工時－請假，`change` = `after` − `before`，單位為分鐘。
  - `dayLabelText(day: DayLabel, date: string): string`：
    - 上班為「{name} {HH:MM}–{HH:MM}」，結束在次日時寫「次日 HH:MM」。
    - 休假為 `name`。
  - `withConfirmStep(route: LeaveRoute, person: SwapPerson): LeaveRoute`：在最前面加上 `{ position: 1, employee: person.name, title: null, action: "confirm", status: "waiting", units: [person.unit] }`，其餘關卡往後一格。
  - `swapProblems(form: { date: string | null; targetId: number | null; targetDate: string | null; reason: string }, today: string): Partial<Record<"date" | "target" | "targetDate" | "reason", string>>`：
    - 「請選擇調班日期。」「調班日期不能早於今天。」
    - 「請選擇調班對象。」「請選擇對象的日期。」
    - 「說明最多 200 字。」
  - `rosterSourceHref(source: RosterSource, viewerId: number): string | null`：
    - `people` 含檢視者 → `/leave?case=…`。
    - `reviewers` 含檢視者 → `/approvals?type=leave&case=…`。
    - 都不含 → null。
- Produces（其他檔案）：
  - `leave-request.ts`：
    - `LeavePost` 的 `leaveSubmit`、`leaveQuote` 加 `substituteId?: number`。
    - 新增 `swapPeople`、`swapDates`、`swapQuote`、`swapSubmit`、`swapConfirm`、`swapDecline`，欄位同 Task 3。
    - `parseLeavePost` 只接受各動作列出的鍵；日期為 `YYYY-MM-DD`；`swapDecline` 的原因修剪後 1–500 字。
    - `LeaveApplication` 改為以 `kind` 區分的聯集，`MyLeaves` 加 `confirmations`。
    - `LeaveRequestBody` 的 `type` 可為 null，並加 `substitute`。`LeaveCase`、`SwapCase` 加 `hours: MonthHours[] | null`。
  - `roster-approval.ts`：
    - `ApprovalStep.action` 加 `"confirm"`；`approvalStepActionLabels.confirm = "確認"`。
    - `approvalStatusLabels` 加 `confirmed: "已同意"`、`declined: "不同意"`。
    - `approvalActionLabels` 加 `confirm: "同意"`、`decline: "不同意"`。
  - `/api/leave`：`leaveQuote`、`swapPeople`、`swapDates`、`swapQuote` 只讀，不取寫入範圍；其餘動作照舊取寫入範圍。

- [ ] **Step 1: 寫失敗的測試**
  - `shift-swap.test.ts`：
    - `dayLabelText`：日班、休假、22:00–次日 06:00。
    - `withConfirmStep`：兩關變三關，第一關為確認，位置依序為 1、2、3。
    - `swapProblems`：各訊息，以及昨天的日期。
    - `rosterSourceHref`：三種結果。
    - `monthHoursRow`：排定 9600、請假 480→960 → `{ before: 9120, after: 8640, change: -480 }`；代班人排定 9600→10080、請假 0 → `change` 480。
  - `leave-request.test.ts`：
    - `parseLeavePost` 接受六個新動作與帶 `substituteId` 的送出。
    - 多出的鍵、錯誤日期、`swapDecline` 沒有原因或超過 500 字、`targetId` 不是正整數 → null。
- [ ] **Step 2**：`npm.cmd test`，預期 FAIL。
- [ ] **Step 3**：實作上列型別、函式與 API 調整。
- [ ] **Step 4**：`npm.cmd test`、`npx.cmd tsc --noEmit -p .` 通過。

### Task 6: 請假/調班頁

**Files:**
- Create: `web/components/shift-swaps.tsx`
- Modify: `web/components/leave-requests.tsx`、`web/components/leave-requests.module.css`、`web/app/leave/page.tsx`

**Interfaces:**
- Consumes: Task 5 的型別與函式；`POST /api/leave`；既有 `LeaveDialog`、`LeaveForm`、`ApprovalSteps`、`ApprovalEvents`、`Done`、`LoadingFeedback`。
- Produces（`shift-swaps.tsx`）：
  - `SwapForm({ today, route, prefillDate, previous, sending, setSending, onSent })`：
    - 欄位依序為：我的日期（`Select`，今天起有上班的日子）*、對象同仁（`Combobox`，`swapPeople` purpose `swap`）*、對象的日期（`Select`，`swapDates`）*、說明（`Textarea`，最多 200 字）。
    - 三者選齊後以 `swapQuote` 顯示交換前後的 `RosterChanges`，有 `problem` 時列為錯誤並停用送出。
    - 下方以 `withConfirmStep` 預覽關卡。
  - `PersonPicker({ date, purpose, value, onChange, invalid })`：以 `Combobox` 搜尋姓名，顯示「姓名・單位」。
  - `RosterChanges({ changes })`：每列為「姓名 日期：原本 → 之後」。
  - `SwapConfirmations({ items })`：
    - 「待我確認」區，沒有時不顯示。
    - 每件列出申請人、單位、類型（調班／代班）、`RosterChanges` 與說明。
    - 「同意」直接送出 `swapConfirm`。
    - 「不同意」開確認對話框，原因必填 1–500 字，送出 `swapDecline`。
    - 完成後 `router.refresh()`。
  - `SwapContent({ swap })`：案件明細的申請內容，包含日期、對象、說明與變更。
- Produces（`web/lib/shift-swap.ts`，供清單與待我確認使用）：
  - `confirmationSummary(item: SwapConfirmation): string`
  - `applicationTitle(application: LeaveApplication): string`
- Changes:
  - `LeaveDialog`：
    - 頂部以 UI SDK `Radio` 群組做「請假」「調班」切換，兩者是 basic 樣式按鈕，圖示分別為 `CalendarMinus`、`ArrowLeftRight`。
    - 退回重送時鎖定原類型。
    - `/leave?date=` 開啟時預設請假；切到調班時，該日不早於今天就帶入為我的日期。
  - `LeaveForm`：
    - 受影響班次恰好一班、`whole`、日期不早於今天時，出現「代班人」（選填，`PersonPicker` purpose `substitute`）。
    - 選了代班人就帶 `substituteId` 重新試算並顯示變更。
    - 路徑預覽改用 `withConfirmStep`。
  - 清單：
    - 調班列顯示「調班 X ↔ 對象 Y」。
    - 有代班人的請假列附「代班：姓名」。
    - 不同意的顯示「對方不同意」。
    - 確認關等待中顯示「待 {姓名} 確認」。
  - `/leave?case=`：
    - `shift_swap` 案件以 `SwapContent` 顯示。
    - 代班人檢視時，假別位置顯示「請假」，不顯示說明與特休。
    - 有 `canConfirm` 時顯示同意、不同意。
- MWG：實作前搜尋並讀取下列主題的指引，記錄採用的指引 id：
  - 可搜尋的下拉選單（combobox）。
  - 單選群組。
  - 表單即時檢查。
  - 確認對話框。
  - 錯誤提示。

- [ ] **Step 1: 寫失敗的測試**：Task 5 的純函式已涵蓋規則，本任務的測試補在 `shift-swap.test.ts`。
  - `confirmationSummary(item)`：調班為「{申請人} 想和你調班」，代班為「{申請人} 請你代班」。
  - `applicationTitle(application)`：調班列與帶代班人的請假列的標題。
- [ ] **Step 2**：`npm.cmd test` FAIL。
- [ ] **Step 3**：實作元件與頁面。
- [ ] **Step 4**：`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build` 通過。
- [ ] **Step 5**：本機瀏覽器以兩個身分走完一次調班與一次代班：送出、待我確認、同意、不同意。
  - 檢查 320 CSS px、200% 文字放大、鍵盤操作（Combobox 與單選群組）、觸控選取、LINE 內開頁面、減少動態效果。
  - 記錄 Modern Web Guidance 指引與 UI SDK 文件。

### Task 7: 主管簽核與班表頁的來源標示

**Files:**
- Modify: `web/components/leave-approvals.tsx`、`web/app/approvals/page.tsx`、`web/components/roster-approval-actions.tsx`、`web/components/roster-overview.tsx`、`web/components/roster-draft-editor.tsx`、`web/lib/roster-view.ts`（若來源欄位需在合併時保留）

**Interfaces:**
- Consumes: Task 5 的 `SwapCard`、`SwapCase`、`RosterSource`、`rosterSourceHref`；Task 6 的 `SwapContent`、`RosterChanges`。
- Produces: `web/lib/shift-swap.ts` 的 `sourceLabel(source: RosterSource): "調班" | "代班"`、`monthHoursText(change: number): string`。
- Changes:
  - **`LeaveApprovals`**：卡片依 `kind` 顯示。調班卡為申請人、單位、「調班 X ↔ 對象 Y」；請假卡有代班人時附「代班：姓名」。
  - **`LeaveReviewCase`**：
    - `shift_swap` 明細顯示 `SwapContent`。
    - 請假明細有代班人時顯示代班人與 `RosterChanges`。
    - 核准、退回、駁回沿用 `ApprovalActions`。
    - 核准得到 409 時顯示錯誤訊息，並保留在頁面上。
    - `hours` 不是 null 時，在申請內容下方顯示「當月工時」表格：人員、月份、核准前、核准後、變動（例如「−8 小時」）。表格下方說明「工時為已生效班表的排定工時（同班表頁月結時數）扣除已核准的請假」，並列出各列的排定工時與請假時數。
  - **`/approvals`**：`?type=leave&case=` 接受 `type === "shift_swap"`。
  - **`ApprovalSteps`**：確認關顯示「確認」與「待確認／已同意／不同意」。確認關不是主管，所以不顯示職稱與角色。
  - **班表頁**：
    - `RosterDay.source` 存在時，格子顯示「調班」或「代班」標籤，與「未生效」標籤同一位置。
    - 當日明細顯示「由請假/調班申請產生」。`rosterSourceHref` 有值時連結到案件，連結文字為「查看申請」。
    - 檢視者來自頁面既有的 `viewerId`。

- [ ] **Step 1: 寫失敗的測試**：在 `shift-swap.test.ts` 加 `sourceLabel(source)`，調班為「調班」、代班為「代班」。加 `monthHoursText(change: number)`：−480 為「−8 小時」、90 為「+1.5 小時」、0 為「不變」。若 `roster-view.ts` 合併日期時會丟掉額外欄位，加測試確認 `source` 保留。
- [ ] **Step 2**：`npm.cmd test` FAIL。
- [ ] **Step 3**：實作。
- [ ] **Step 4**：`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build` 通過。
- [ ] **Step 5**：本機瀏覽器檢查以下項目，並記錄 Modern Web Guidance 指引：
  - 主管簽核的調班卡與明細（含當月工時表格），以及確認關等待中時主管看不到案件。
  - 核准後班表總覽與排班頁的標籤與連結。
  - 檢視者分別為申請人、主管、無關同仁時連結的有無。
  - 320 CSS px。

### Task 8: 文件、回復腳本、驗證與交付

**Files:**
- Create: `database/tools/rollback-shift-swaps.sql`
- Modify:
  - `docs/development-requirements.md`：§2.5 按鈕清單、§3.3 臨時調班與請假、§3.5 主管簽核、班表頁的來源標示。
  - `docs/approval-workflow.md`：確認關、核准時產生新班表、只擋涉及的人的修改中班表。
  - `web/README.md`、`database/README.md`。

- [ ] **Step 1**：更新文件，寫入本計畫實際做出的規則，包含「待使用者確認的設計決定」的確認結果。
- [ ] **Step 2**：依「資料庫異動清單」的回復方式寫回復腳本。被取代函式的取代前內容，從正式環境以 `pg_get_functiondef` 取得，並確認與上表的來源 migration 相同。
- [ ] **Step 3**：在 `wjcch_db_test` 確認可往返：重新套用 migration → 執行回復腳本 → 再套用一次。然後 `.\scripts\hr-db.ps1 verify`、`npm.cmd test`、`npx.cmd tsc --noEmit -p .`、`npx.cmd next build` 全數通過。
- [ ] **Step 4**：套用正式環境。
  1. 確認被取代函式在正式環境的 md5 與本機套用前一致。
  2. `apply_migration`，名稱 `add_shift_swaps`。
  3. 以 `db_owner` 寫入 `db_migrations.hr`。
  4. 比對新表、新欄位、限制、索引、RLS、函式 md5 與本機一致。
  5. 確認 `hr_web_pilot` 仍只能 EXECUTE 入口函式，`anon`、`authenticated` 沒有任何權限。
  6. 確認未登入呼叫回 401。
- [ ] **Step 5**：提交並部署。
  1. 只暫存本計畫的檔案與區塊，分資料庫、網頁、文件提交。英文主旨，結尾 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。
  2. 推送 `main`，確認 Vercel 部署 READY。
  3. 線上 `/leave`、`/approvals?type=leave` 回應 200。未登入的 `POST /api/leave`（`swapSubmit`）回 401，外部來源回 403。
- [ ] **Step 6**：交使用者驗收。
  - 回報實際套用的環境、異動、結果與未涵蓋的檢查。
  - 請使用者以實際或切換的身分完成一件調班與一件代班：申請、確認、簽核，並確認班表與出勤更新。
  - 若以身分切換建立測試案件，驗收後需要刪除案件或還原班表時另列清單，經同意後執行。
