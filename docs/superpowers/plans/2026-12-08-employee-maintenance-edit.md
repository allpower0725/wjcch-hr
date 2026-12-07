# 員工資料維護：新增、編輯與異動紀錄 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 有「員工資料維護」使用權的人可新增與編輯員工，每次變更都記入異動紀錄並顯示在明細。

**Architecture:** 一個 `SECURITY DEFINER` 儲存函式負責核對權限、正規化、驗證與寫入，並在交易內設定操作者；`hr.employee` 上的 AFTER 觸發器把每次新增或欄位變更寫進異動紀錄表，資料庫直接修改也會記錄。網頁沿用 `/api/employees`，在明細對話框內切換查看與表單。

**Tech Stack:** PostgreSQL 17（本機 Docker `wjcch`、Supabase `wjcch`）、pytest（`wjcch-collector-test:hr-modes`）、Next.js 16、React 19、UI SDK（Dialog、Field、Input、Date Input、Radio、Select、Textarea、Button）、lucide-react、`pg`、Node test runner。

**Spec:** `docs/superpowers/specs/2026-12-08-employee-maintenance-edit-design.md`

## Global Constraints

- 只異動 `hr` schema，以 `SET LOCAL ROLE hr`、`lock_timeout = '10s'` 建立物件；journal checksum 為 LF 文字的 SHA-256。
- 新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot`，只把 `hr.employee_maintenance_save(bytea, jsonb)` 授予 `hr_web_pilot`。異動紀錄表不授權給任何網站角色。
- 錯誤格式 `{ status, error, field? }`；欄位規則與訊息依規格 §4，網頁與資料庫一字不差。
- 「今天」以 `Asia/Taipei` 日期計算。
- 介面使用 UI SDK；最小字級 `1rem`、主要欄位標籤 `1.125rem`、觸控目標 ≥ 48 × 48 CSS px；不新增動效。
- 正式環境不建立測試員工。

## Review Focus

1. 非管理者直接呼叫儲存函式改既有員工的員編或證號：回 403（`test_identity_fields_need_system_admin`）。
2. 同一份表單儲存兩次（第二次帶舊的 `updatedAt`）：回 409 且資料不變（`test_stale_update_is_rejected`）。
3. 把狀態從離職改回在職：離職日自動清除，紀錄寫出離職日變更（`test_resign_date_follows_status`）。
4. 只送出與目前相同的值：不寫入、`updated_at` 不變、不留紀錄（`test_unchanged_save_writes_nothing`）。
5. 日期只填一半就送出：網頁擋下並提示，不會當成清空（瀏覽器驗證）。

---

### Task 1: 資料庫 migration

**Files:** Create `database/migrations/20261208130000_add_employee_maintenance_edit.sql`、`database/tools/rollback-employee-maintenance-edit.sql`、`database/tests/test_employee_maintenance_edit.py`；Modify `database/tests/test_employee_maintenance.py`（權限測試加入儲存函式）。

**Interfaces:** Produces `hr.employee_maintenance_save(p_login bytea, p_request jsonb) RETURNS jsonb`。請求 `{ employeeId: int|null, updatedAt: string|null, employee: { employeeNo, name, gender, birthDate, nationalId, unitId, jobTitleId, jobDutyId, employmentTypeId, employment, hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail, attendanceRequired, attendanceExceptionReason, note } }`。清單另含 `canEditIdentity` 與 `options: { units: [{ id, name, parentId, depth }], jobTitles, jobDuties, employmentTypes: [{ id, name }] }`；明細另含 `jobTitleId, jobDutyId, employmentTypeId, history: [{ at, action, actor: { employeeId, employeeNo, name } | null, changes: [{ field, before?, after? }] }], historyTotal`。異動欄位名稱：`employeeNo, name, gender, birthDate, nationalId, unit, jobDuty, jobTitle, employmentType, employment, hireDate, resignDate, mobilePhone, phoneArea, phoneNumber, phoneExt, email, addressCity, addressDistrict, addressDetail, attendanceRequired, attendanceExceptionReason, zkUserId, note`。

- [ ] 寫測試：`test_save_requires_sign_in_and_access`、`test_create_with_identity_by_any_editor`、`test_identity_fields_need_system_admin`、`test_cannot_change_own_status`、`test_fields_are_normalized`、`test_field_rules`（參數化各欄位訊息）、`test_duplicates_are_rejected`、`test_stale_update_is_rejected`、`test_unknown_employee`、`test_inactive_options_only_kept`、`test_resign_date_follows_status`、`test_unchanged_save_writes_nothing`、`test_history_records_changes`、`test_direct_changes_have_no_actor`、`test_overview_options_and_identity_flag`、`test_edit_objects_are_private`；確認失敗。
- [ ] 寫 migration，套用到 `wjcch_db_test` 並寫入 journal，跑完整 `database/tests`。
- [ ] 寫回復 SQL，在測試庫交易內執行並確認物件移除、函式還原後 ROLLBACK。

### Task 2: 網頁資料與 API

**Files:** Modify `web/lib/employee-maintenance.ts`、`web/lib/employee-maintenance.test.ts`、`web/lib/employee-maintenance-db.ts`、`web/app/api/employees/route.ts`。

**Interfaces:** Produces `nationalIdValid(value: string): boolean`、`normalizeEmployee(input: EmployeeInput): EmployeeInput`、`employeeIssues(input: EmployeeInput, context: { creating: boolean; today: string }): EmployeeIssues`、`parseEmployeeRequest(value): EmployeeRequest | undefined`（`detail` 或 `save`）、`changeLines(change: EmployeeChange): string[]`、`draftFromRecord(record)`、`blankEmployee()`、`taipeiToday(now?: Date): string`、`saveEmployee(mode, request): Promise<EmployeeSaveResult>`。

- [ ] 單元測試：檢查碼（合法、錯一碼、舊式居留證第二碼字母、小寫輸入）、正規化（空白、大小寫、手機的「-」、離職日與免打卡原因的清除）、§4 每條格式規則、請求格式（缺欄位、型別錯、超長字串、`employeeId` 與 `updatedAt` 的組合）、異動文字（遮蔽欄位、日期、狀態、是否、空值）。
- [ ] 實作，API 依 `action` 分流，儲存以讀寫交易呼叫（本機）或 `queryCloudPilot`（正式）。

### Task 3: 表單、編輯、新增與異動紀錄介面

**Files:** Create `web/components/employee-form.tsx`；Modify `web/components/employee-maintenance.tsx`、`web/components/employee-maintenance.module.css`。

- [ ] 查 Modern Web Guidance（表單、自動填入、對話框）與 UI SDK 的 Date Input、Radio、Field 文件。
- [ ] 清單列「新增員工」；明細「編輯」；表單分區與欄位、管理者限定欄位、提醒、條件欄位、未儲存提示、伺服器錯誤對應欄位；明細「異動紀錄」。
- [ ] 本機瀏覽器：合成員工新增、編輯、重複員編、過期儲存、Esc 擋下；320 CSS px、200% 文字、鍵盤；結束後刪除合成員工與其紀錄。

### Task 4: 文件與上線

- [ ] 更新 `docs/development-requirements.md`（§2.5 按鈕、§3.4）、`database/README.md`、`web/README.md`。
- [ ] `npm test`、`tsc --noEmit`、`npm run build`；套用 Supabase、寫入 journal、核對觸發器與權限、advisors；推送 `main`，確認 Vercel 部署。
