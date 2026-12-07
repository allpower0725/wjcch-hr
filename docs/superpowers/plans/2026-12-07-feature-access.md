# 功能使用授權 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 系統管理者可在「功能使用授權」查看每個功能依職務判定的使用者並個別指定人員；資料庫提供共用的使用權判定，頁首的權限角色依院級／部級／單位主管正確標示。

**Architecture:** 新增 `hr.access_feature` 與 `hr.access_feature_grant`，層級由 `hr.access_levels()` 依主管指派與系統管理者授權判定。網頁透過兩個 `SECURITY DEFINER` 管理函式讀寫，沿用「LINE 綁定管理」的頁面、API 與連線寫法。

**Tech Stack:** PostgreSQL 17（本機 Docker `wjcch`、Supabase `wjcch`）、pytest（`wjcch-collector-test:hr-modes`）、Next.js 16 App Router、React 19、UI SDK、lucide-react、`pg`、Node test runner + tsx。

**Spec:** `docs/superpowers/specs/2026-12-07-feature-access-design.md`

## Global Constraints

- 只異動 `hr` schema；migration `database/migrations/20261208090000_add_feature_access.sql`，以 `SET LOCAL ROLE hr` 建立物件。
- 層級值：`admin`、`executive`、`department`、`unit`；功能預設層級只能是前三者的子集合。
- 功能代碼格式 `^[a-z][a-z0-9_]{2,39}$`；初始功能 `employee_maintenance`／「員工資料維護」／預設 `{executive,department,admin}`、可個別指定。
- 指定與移除備註皆必填，去除前後空白後 1–200 字。
- 使用權只給 `employment_status = 'active'` 的員工。
- 新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`；`hr_web_pilot` 存在時授予 `admin_access_features`、`admin_access_feature_change`、`login_access_features`。
- 錯誤格式 `{ status, error, field? }`，與 LINE 綁定管理一致；401「請重新登入。」、403「此功能限系統管理者使用。」。
- 介面使用 UI SDK；最小字級 `1rem`、欄位標籤 `1.125rem`、觸控目標 ≥ 48 × 48 CSS px；不新增 GSAP 動效，沿用 `AnimatedMain`。
- migration journal checksum 為檔案 UTF-8 文字（換行 `\n`）的 SHA-256 hex。

## Review Focus

1. 兩位管理者同時指定同一人到同一功能 → 一筆成功、另一筆 409（Task 1 `test_concurrent_grants_keep_one`）。
2. 被指定的人離職後 → `access_feature_allowed` 為 false，管理頁仍列出指定並標示離職（Task 1 `test_resigned_employee_loses_access`）。
3. 部級主管被改成留職停薪或主管指派結束 → 失去依職務的使用權（Task 1 `test_levels_follow_current_assignments`）。
4. 護理長、代理組長的頁首角色變「單位主管」，班表單位清單不變（Task 1 `test_staff_role_labels`）。
5. 對已可使用的人或不可指定的功能送出指定 → 422 且不寫入（Task 1 `test_grant_rejections`）。

---

### Task 1: 資料庫 migration、回復與測試

**Files:**
- Create: `database/migrations/20261208090000_add_feature_access.sql`
- Create: `database/tools/rollback-feature-access.sql`
- Test: `database/tests/test_feature_access.py`

**Interfaces:**
- Produces:
  - `hr.access_levels(p_employee integer) RETURNS text[]`（STABLE，未在職回傳空陣列）
  - `hr.access_feature_allowed(p_employee integer, p_feature text) RETURNS boolean`
  - `hr.login_access_features(p_login bytea) RETURNS text[]`（SECURITY DEFINER）
  - `hr.admin_access_features(p_login bytea) RETURNS jsonb`：`{ viewerId, features: [{ key, title, description, defaultLevels, allowGrant, members: [{ employeeId, employeeNo, name, unit, levels }], grants: [{ grantId, employee: Person & { unit, employment }, grantedAt, grantedBy: Person, note }], history: [{ id, type: "granted"|"revoked", at, employee, actor, note }] }], employees: [{ employeeId, employeeNo, name, unit, jobTitle }] }`
  - `hr.admin_access_feature_change(p_login bytea, p_request jsonb) RETURNS jsonb`：request `{ action: "grant", feature, employeeId, note }` 或 `{ action: "revoke", grantId, note }`；成功回傳同 `admin_access_features`
  - `hr.line_web_pilot_staff_role(bytea)` 回傳 `executive|department|unit|employee`

- [ ] **Step 1:** 寫測試：`test_levels_follow_current_assignments`、`test_staff_role_labels`、`test_default_and_granted_access`、`test_grant_rejections`（功能不存在、不可指定、未在職、已有指定、已依職務可用、備註空白或超過 200 字）、`test_revoke_requires_note_and_active_grant`、`test_resigned_employee_loses_access`、`test_non_admin_is_refused`（401／403）、`test_concurrent_grants_keep_one`、`test_feature_access_storage_and_functions_are_private`。
- [ ] **Step 2:** 用 `docker run ... wjcch-collector-test:hr-modes pytest database/tests/test_feature_access.py` 確認失敗。
- [ ] **Step 3:** 寫 migration：兩張表、索引（有效指定唯一、員工、紀錄時間）、RLS、初始功能、五個函式、改寫 staff role、權限。寫入使用 `lock_timeout = '3s'` 與 `FOR UPDATE`。
- [ ] **Step 4:** 套用到 `wjcch_db_test` 並寫入 journal，跑完整 `database/tests` 通過。
- [ ] **Step 5:** 寫回復 SQL（還原 20261202082201 的 staff role、刪除函式與資料表、刪除 journal），在測試庫交易內驗證後 ROLLBACK。

### Task 2: 網頁資料層

**Files:**
- Create: `web/lib/feature-access.ts`、`web/lib/feature-access.test.ts`、`web/lib/feature-access-db.ts`
- Modify: `web/lib/features.ts`（`Role` 加 `unit`／「單位主管」；新增 `featureAccessFeature`，slug `admin/feature-access`，icon `shield`，group `admin`）、`web/lib/line-test-db.ts`（`staff_role` 型別加 `unit`，scope 依角色）

**Interfaces:**
- Produces（`feature-access.ts`）：型別 `AccessLevel`、`AccessOverview`、`AccessFeature`、`AccessGrant`、`AccessEvent`、`AccessError`；`accessNoteLimit = 200`；`levelLabels`；`parseAccessRequest(value: unknown): AccessRequest | undefined`；`accessTime(value: string): string`；`grantableEmployees(overview, featureKey)`。
- Produces（`feature-access-db.ts`）：`readFeatureAccess(mode)`、`changeFeatureAccess(mode, request)`。

- [ ] **Step 1:** 寫 `feature-access.test.ts`：解析 grant／revoke、拒絕備註空白與 201 字、拒絕非正整數 id、`grantableEmployees` 排除已可使用者。
- [ ] **Step 2:** 實作並跑 `npm test` 通過。

### Task 3: 管理頁、API 與首頁卡片

**Files:**
- Create: `web/app/admin/feature-access/page.tsx`、`web/app/api/admin/feature-access/route.ts`、`web/components/feature-access-admin.tsx`、`web/components/feature-access-admin.module.css`
- Modify: `web/components/portal.tsx`（卡片、圖示 `shield`）、`web/lib/features.ts`（`featureForPath`）

- [ ] **Step 1:** API：同源與 JSON 檢查、系統管理者檢查，呼叫 `changeFeatureAccess`。
- [ ] **Step 2:** 頁面與元件：功能選單、「使用人員」「授權紀錄」分頁、指定對話框（Combobox 搜尋在職員工＋備註）、移除對話框（原因）。
- [ ] **Step 3:** `npm run typecheck`、`npm test`、`npm run build` 通過；本機 `HR_LINE_TEST=1` 以系統管理者驗收 320 px、200% 文字、鍵盤與觸控。

### Task 4: 文件與部署

**Files:**
- Modify: `docs/development-requirements.md`（§2.3 授權、§2.5 按鈕清單）、`web/README.md`、`database/README.md`

- [ ] **Step 1:** 更新文件。
- [ ] **Step 2:** 正式 Supabase `wjcch.hr` 套用 migration 並寫入 journal，唯讀核對 4 位依職務判定的人員。
- [ ] **Step 3:** commit、推送 `main`，確認 Vercel Production READY。
