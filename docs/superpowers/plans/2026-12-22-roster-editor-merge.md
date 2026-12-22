# 班表編輯整合（第 1 步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 把「班表一覽」與「班表編輯」合成一個可以直接編輯的行事曆，並移除班表下載。

**Architecture:** `RosterView` 只剩 `month` 與 `week`，預設 `week`。月、週都用單位行事曆呈現，點可編輯的格子就把排班人員切到該員並開啟現有的班次視窗。週切換從 `RosterWeek` 移到共用工具列。

**Tech Stack:** Next.js 16、React 19、`@ui-sdk/react`、CSS modules 與 container queries。不動資料庫。

**Spec:** [設計文件](../specs/2026-12-22-roster-editor-merge-design.md) 第 4、9 節

## Global Constraints

- 電腦版排班單位約 45%、排班人員約 35%，其餘為按鈕；窄版分列。
- 年月切換、週切換、「月／週」同一列；週切換只在週檢視顯示。
- 舊網址 `view=edit` 改用週檢視。
- 觸控目標至少 48px、字級至少 1rem，320px 與 200% 文字放大時頁面不橫向捲動。
- 「請假/調班」與「主管簽核」的行事曆外觀不變。

## Review Focus

- 週檢視跨月時點鄰月的格子：切換到該月並選取那天，不開啟視窗。
- 月檢視點已選取的日期：仍會開啟班次視窗。
- 已送出、已生效或整月長假的人員：格子不可編輯，也沒有批次按鈕。
- 從週檢視開始批次後改選人員、結束或完成：都回到週檢視。
- 只能編輯自己的員工：同事的格子是純文字。

### Task 1：日期格文字與檢視型別

**Files:** Modify `web/lib/roster-view.ts`、`web/lib/roster-calendar.ts`；Test `web/lib/roster-view.test.ts`

**Produces:**
- `RosterView = "month" | "week"`
- `initialRosterView(value: unknown): RosterView`
- `shiftBadge(entry: RosterEntry | undefined, editable: boolean): string`

- [x] 先寫測試：`initialRosterView("month")` 為 `month`，`"week"`、`"edit"`、`undefined` 都是 `week`；`shiftBadge` 對 `R` 回傳「例」、`D` 回傳「D」、未排且可編輯回傳「＋」、未排且唯讀回傳空字串
- [x] 執行 `npm test`，確認新測試失敗
- [x] 實作，並刪除不再使用的 `effectiveDays` 與其測試
- [x] 執行 `npm test`，確認全部通過

### Task 2：整合行事曆

**Files:** Modify `web/components/roster-draft-editor.tsx`、`web/components/roster-overview.tsx`、`web/components/roster-unit-select.tsx`、`web/app/roster/page.tsx`、`web/components/roster-draft.module.css`、`web/components/leave-calendar.module.css`

**Produces:**
- `RosterWeekNav({ date, navigationPending, selectDate })`
- `RosterWeek` 新增 `selectedId?: number` 與 `cellAction?(person, day): { label: string; run(): void } | undefined`
- `RosterMonthlyHours` 移除 `effectiveOnly`，固定標示「含尚未生效班次」

- [x] 工具列、控制列、月與週的編輯操作、批次來回切換依設計文件第 4 節實作
- [x] 兩欄版面規則移到 `leave-calendar.module.css`，讓「請假/調班」維持原樣
- [x] 執行 `npm run typecheck`，確認沒有錯誤

### Task 3：移除班表下載並更新文件

**Files:** Delete `web/app/api/roster/export/route.ts`、`web/lib/roster-export.ts`、`web/lib/roster-export-xlsx.ts`、`web/lib/roster-export.test.ts`；Modify `docs/development-requirements.md`、`web/README.md`

- [x] 刪除檔案，以 `grep -rn "roster-export\|roster/export" web/app web/components web/lib` 確認沒有殘留
- [x] 更新 §2.5、§3.2、§3.3 的描述
- [x] 執行 `npm test`、`npm run typecheck`、`npm run build`

### Task 4：瀏覽器驗證與上線

- [x] 以 `wjcch_db_test` 的合成資料檢查 Review Focus 各項，以及 1280px、375px、320px、200% 文字與鍵盤操作；完成後清除資料
- [x] 確認「請假/調班」與「主管簽核」行事曆外觀不變
- [x] 提交並推送 `main`，確認 Vercel 部署完成
