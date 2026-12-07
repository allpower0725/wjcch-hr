# 員工資料維護（唯讀）與 LINE 大頭照 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 具「員工資料維護」使用權的人可從首頁進入唯讀的員工清單與明細，並看到員工的 LINE 大頭照或預設圖示。

**Architecture:** LINE 驗證回傳的 `picture` 由伺服器記錄到登入流程與有效綁定。兩個 `SECURITY DEFINER` 讀取函式核對登入與 `hr.access_feature_allowed`，回傳清單與單筆明細。網頁沿用功能使用授權的頁面、API 與連線寫法。

**Tech Stack:** PostgreSQL 17（本機 Docker `wjcch`、Supabase `wjcch`）、pytest（`wjcch-collector-test:hr-modes`）、Next.js 16、React 19、UI SDK（Avatar、Dialog、Select、Input、Field、Button）、lucide-react、`pg`、Node test runner。

**Spec:** `docs/superpowers/specs/2026-12-08-employee-maintenance-read-design.md`

## Global Constraints

- 只異動 `hr` schema，以 `SET LOCAL ROLE hr` 建立物件；journal checksum 為 LF 文字的 SHA-256。
- 大頭照網址格式：`^https://profile\.line-scdn\.net/[A-Za-z0-9._~/-]+$`，全長 ≤ 530 字元且不含 `..`（PostgreSQL 正規式的次數上限是 255，不能寫成 `{1,500}`）；顯示時加 `/large`。
- 新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot`，再只把網站入口授予 `hr_web_pilot`。
- 錯誤格式 `{ status, error }`；401「請重新登入。」、403「沒有使用「員工資料維護」的權限。」、404「找不到這位員工，請重新載入。」。
- 介面使用 UI SDK；最小字級 `1rem`、觸控目標 ≥ 48 × 48 CSS px；沿用 `AnimatedMain`，不新增動效。

## Review Focus

1. 首次綁定：開始時記下的照片在完成綁定後出現在綁定上（`test_first_binding_carries_picture`）。
2. LINE 移除照片：下次登入把網址清成空值（`test_sign_in_refreshes_and_clears_picture`）。
3. 解除綁定後照片不再出現（`test_revoke_clears_picture`、清單 `avatarUrl` 為 null）。
4. 個別指定被移除或員工留停後立即無法讀取（`test_access_follows_feature_access`）。
5. 清單不含證號、生日、地址數值（`test_list_omits_personal_values`）。

---

### Task 1: LINE 大頭照 migration

**Files:** Create `database/migrations/20261208100000_add_line_profile_picture.sql`、`database/tools/rollback-line-profile-picture.sql`、`database/tests/test_line_profile_picture.py`；Modify `database/tools/line-web-test-functions.sql`。

**Interfaces:** Produces `hr.record_line_picture(p_hash bytea, p_picture text) RETURNS boolean`、`hr.line_web_pilot_picture(p_hash bytea, p_picture text) RETURNS boolean`、`hr.line_web_test_picture(bytea, text)`（本機）、欄位 `employee_line_binding.picture_url/picture_checked_at`、`line_login_session.picture_url`。

- [ ] 寫測試：`test_sign_in_refreshes_and_clears_picture`、`test_first_binding_carries_picture`、`test_revoke_clears_picture`、`test_rejects_other_urls_and_unknown_sessions`、`test_pilot_picture_only_for_pilot_channel`、`test_picture_functions_are_private`；確認失敗。
- [ ] 寫 migration（欄位、CHECK、`confirm_line_binding` 只多帶照片、兩個函式、觸發器、權限），套用到 `wjcch_db_test` 並寫入 journal，跑完整 `database/tests`。
- [ ] 寫回復 SQL，在測試庫交易內驗證後 ROLLBACK。

### Task 2: 員工資料讀取 migration

**Files:** Create `database/migrations/20261208110000_add_employee_maintenance_read.sql`、`database/tools/rollback-employee-maintenance-read.sql`、`database/tests/test_employee_maintenance.py`。

**Interfaces:** Produces `hr.employee_maintenance_list(p_login bytea) RETURNS jsonb`、`hr.employee_maintenance_detail(p_login bytea, p_employee integer) RETURNS jsonb`。清單員工欄位：`employeeId, employeeNo, name, unitId, unit, jobTitle, jobDuty, employmentType, employment, hireDate, resignDate, hasNationalId, hasBirthDate, avatarUrl`。明細另含 `gender, birthDate, nationalId, unitPath, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail, attendanceRequired, attendanceExceptionReason, note, lineBoundAt, createdAt, updatedAt`。

- [ ] 寫測試：`test_access_follows_feature_access`、`test_list_omits_personal_values`、`test_units_form_a_tree`、`test_detail_returns_full_record`、`test_detail_rejects_unknown_employee`、`test_avatar_comes_from_active_binding`、`test_read_functions_are_private`；確認失敗。
- [ ] 寫 migration，套用並跑完整 `database/tests`；寫回復 SQL 並驗證。

### Task 3: 網頁

**Files:** Create `web/lib/employee-maintenance.ts`、`web/lib/employee-maintenance.test.ts`、`web/lib/employee-maintenance-db.ts`、`web/lib/line-picture.ts`、`web/lib/line-picture.test.ts`、`web/app/employees/page.tsx`、`web/app/api/employees/route.ts`、`web/components/employee-maintenance.tsx`、`web/components/employee-maintenance.module.css`；Modify `web/app/api/line/verify/route.ts`、`web/lib/line-binding-response.ts`、`web/lib/line-test-db.ts`、`web/lib/line-pilot-queries.ts`、`web/lib/features.ts`、`web/components/portal.tsx`、`web/app/page.tsx`。

- [ ] 單元測試：`linePicture()` 只接受 LINE 網址，帶查詢字串或 `..` 的一律不收；搜尋、單位含下層、狀態篩選、`parseEmployeeRequest`。
- [ ] 實作資料層、API、頁面、清單、明細對話框與大頭照；首頁卡片依 `login_access_features`。
- [ ] 本機瀏覽器驗證（320 px、200% 文字、鍵盤、圖片失敗時的圖示），`npm test`、`npm run build`。

### Task 4: 文件與上線

- [ ] 更新 `docs/development-requirements.md`（§2.2 LINE 大頭照、§2.5 按鈕、§3.4 員工資料維護）、`database/README.md`、`web/README.md`。
- [ ] 正式環境依序套用兩個 migration 並寫入 journal，跑 advisors，核對人數；推送 `main`，確認 Vercel READY。
