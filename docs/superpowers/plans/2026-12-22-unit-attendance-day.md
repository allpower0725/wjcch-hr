# 單位出勤（第 1 步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 主管在「單位出勤」看到所轄同仁當日的出勤，並可開啟每位同仁當月的打卡紀錄。

**Architecture:** 一個唯讀資料庫函式依操作者的範圍回傳名單，每人的出勤直接取自既有的 `hr.attendance_shifts` 與 `hr.attendance_month`。網頁以既有的 `lib/attendance.ts` 判定與標示，分組在 `lib/unit-attendance.ts`，個人明細重用 `AttendanceView`。

**Tech Stack:** PostgreSQL（schema `hr`）、Next.js 16、React 19、`@ui-sdk/react`、CSS modules、GSAP。

**Spec:** [設計文件](../specs/2026-12-22-unit-attendance-design.md)

## Global Constraints

- 所有新函式只讀取；不改出勤判定函式，不新增資料表、欄位、索引或觸發器。
- 範圍外的單位或同仁一律回覆 404，沒有使用權回覆 403，未登入回覆 401。
- 班表未生效、未排班、免打卡與未設定打卡帳號都不算異常。
- 看不到請假說明與補申請原因；明細沒有申請按鈕與案件連結。
- 觸控目標至少 48px、字級至少 1rem，320px 與 200% 文字放大時頁面不橫向捲動。
- `month` 讀取功能在這一步的資料庫函式一併完成，畫面在第 2 步。

## Review Focus

- 主管隸屬 A 單位、只管理 B 單位：看得到 B，看不到 A。（Task 1）
- 指派已到期或指派單位已停用：失去範圍。（Task 1）
- 從下個月的當日檢視開啟沒有下月班表的同仁：改開本月，不顯示錯誤。（Task 1）
- 免打卡的人與整班請假簽核中的人：不列入需留意。（Task 2）
- 網址帶不合法或超出範圍的日期、單位、同仁：顯示找不到頁面，不是系統錯誤。（Task 3）

### Task 1：資料庫函式與使用權

**Files:** Create `database/migrations/20261223130000_add_unit_attendance.sql`、`database/tools/rollback-unit-attendance.sql`；Test `database/tests/test_unit_attendance.py`

**Produces:**
- `hr.unit_attendance_scope(p_operator integer) RETURNS TABLE(department_id integer)`
- `hr.unit_attendance(p_actor integer, p_request jsonb) RETURNS jsonb`
- `hr.my_unit_attendance(p_login bytea, p_request jsonb) RETURNS jsonb`，SECURITY DEFINER，只授權 `hr_web_pilot`
- `hr.admin_identity_switch_request` 的唯讀動作 `unitAttendance`，其餘內容取自 `20261222230000_add_attention_items.sql`
- 請求：`{view: "access"}`、`{view: "day", date, unitId?}`、`{view: "month", month, unitId?}`、`{view: "person", employeeId, month}`
- `access` 回覆 `{allowed}`；`day` 與 `month` 回覆 `{today, firstMonth, lastMonth, first, last, unitId, units: [{id, name, parentId, depth}], people: [{employeeId, employeeNo, name, unitId, unit, jobTitle, onLeave, rostered, longLeaves, hasAccount, exempt, syncedAt, days}]}`；`person` 回覆 `{employee, attendance}`

- [ ] 先寫測試並確認失敗：各職務與個別指定的範圍、範圍外 404、無使用權 403、`day` 的 `days` 等於 `hr.attendance_shifts`、`person` 的 `attendance` 等於 `hr.my_attendance`、身分切換、函式權限
- [ ] 寫 migration 與回復腳本，在 `wjcch_db_test` 套用後測試通過
- [ ] 在同一交易執行「回復、重新套用」，確認函式定義與套用前相同，且既有功能的依職務名單不變
- [ ] 提交

### Task 2：分組與網址

**Files:** Create `web/lib/unit-attendance.ts`、`web/lib/unit-attendance.test.ts`；Modify `web/lib/feature-access.ts`、`web/lib/feature-access.test.ts`、`web/lib/features.ts`、`web/lib/features.test.ts`

**Produces:**
- `groupDay(people: UnitAttendancePerson[], date: string): UnitDay`，含 `attention`、`working`、`away` 三組 `UnitDayRow[]` 與 `counts`
- `rowBadges(row: UnitDayRow): DayBadge[]`
- `earliestSync(people): string | null`
- `unitAttendanceHref({ unit, date, person, month }): string`
- `unitAttendanceFeature`（`/unit-attendance`，管理服務）；`accessLevels` 加入 `unit`

- [ ] 先寫測試並確認失敗：缺卡在前、免打卡與整班請假不列入需留意、整月沒有生效班表標示「班表未生效」、只有那天沒排標示「未排班」、最早更新時間
- [ ] 實作並執行 `npm test`，確認通過
- [ ] 提交

### Task 3：頁面

**Files:** Create `web/lib/unit-attendance-db.ts`、`web/app/unit-attendance/page.tsx`、`web/components/unit-attendance.tsx`、`web/components/unit-attendance.module.css`、`web/components/unit-attendance-art.tsx`；Modify `web/components/attendance-view.tsx`、`web/app/page.tsx`、`web/components/portal.tsx`

**Produces:**
- `canOpenUnitAttendance(mode)`、`readUnitDay(mode, { date, unitId })`、`readUnitPerson(mode, { employeeId, month })`，都依身分切換
- `AttendanceView` 新增 `other?: { monthHref: string; date?: string }`，提供時隱藏申請按鈕與案件連結，並改用「這位同仁」

- [ ] 依設計文件第 5.1、5.3、5.4 節實作；使用 UI SDK 與共用樣式
- [ ] 執行 `npm test`、`npm run typecheck`、`npm run build`
- [ ] 提交

### Task 4：文件、驗證與上線

**Files:** Modify `docs/development-requirements.md`、`web/README.md`

- [ ] 更新 §2.3、§2.4、§2.5、§3.1
- [ ] 以 `wjcch_db_test` 的合成資料檢查 Review Focus、1280px、375px、320px、200% 文字與鍵盤操作，完成後清除資料
- [ ] 審查整個變更並修正問題
- [ ] 套用雲端資料庫、核對函式校驗值，推送 `main`，確認 Vercel 部署完成
