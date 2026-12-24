# 全單位排班 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 排班主管在一張「人員 × 日期」的月表排完全單位班表，並從同一頁送出、重新送出簽核。

**Architecture:** 主管未送出的編輯存在 `roster_unit_plan`。送出時由 `roster_unit_sheet_send` 建立一份完整的 `submitted` 版本與每人一筆新的送出紀錄，前一份改為 `withdrawn` 並記 `replace`。網站沿用 `/api/roster/approval`，滿版視窗為新元件，與「新增班次」共用時段編輯。

**Tech Stack:** PostgreSQL 函式（schema `hr`）、Next.js 16 / React 19、UI SDK、GSAP、pytest、node:test

**Spec:** [全單位排班設計](../specs/2026-12-24-unit-roster-screen-design.md)

## Global Constraints

- 資料庫只動設計 §9 列出的項目，全部在一份 migration `20261227090000_add_unit_roster_sheet.sql`。
- 網站不新增對外授權，一律經 `roster_approval_request`。
- 鎖定順序：7101（依員工編號遞增）→ 8292 → 8293（月份）→ 8291。
- 特休與補休分開顯示，不加總。
- 提示只用 placeholder 與即時檢查，不寫「必填」。字級最小 1rem，觸控高度 48px，支援 320px、200% 字級與鍵盤。
- 動效支援 `prefers-reduced-motion`，元件卸載時清理。
- 畫面以 `.local/mockups/unit-roster/` 的核准示意圖為準。

## Review Focus

1. 主管把已生效的人整月清空：不能送出，否則舊班表會被沿用而復活。
2. 特休未設定的人，原班表已有特休：重新送出不應因此被擋，只檢查新增的天數。
3. 退回後有調班生效：該列要提示，不能悄悄蓋掉。
4. 同仁按送出的同時主管送出：以鎖定與 `baseKey` 判斷，後者重新載入並保留編輯。
5. 班別已停用或屬於別單位，但格子原本就在用：可以保留並微調，不能新排。

---

### Task 1：資料表、限制條件、預約休

**Files:** Create `database/migrations/20261227090000_add_unit_roster_sheet.sql`；Test `database/tests/test_unit_roster_sheet.py`

- [ ] 測試：兩張表啟用 RLS 且只有 `hr` 有權限；`RQ` 存在且同仁可用 `roster_draft_save` 排入；`roster_swap_changes` 把 `RQ` 換成 `R`；重置清除 `roster_unit_plan`、保留 `roster_unit_order`
- [ ] 實作並套用到 `wjcch_db_test`，測試通過

### Task 2：讀取、儲存、排序

**Interfaces — Produces:**
- `roster_unit_sheet_days(unit, month) → (employee_id, source, version_id, submission_id)`，`source` 為 `member`／`case`／`effective`／`none`
- `roster_unit_sheet(actor, unit, month) → {unit, month, baseKey, people, days, previous, leaveDays, longLeaves, shifts, plan, version, stage, route}`
- `roster_unit_sheet_save(actor, unit, month, revision, changes, keys) → {revision}`
- `roster_unit_order_save(actor, unit, ids) → {saved: true}`
- `changes`：`[{employeeId, date, kind: 'work'|'off'|null, code, note, starts, ends}]`
- 操作名稱 `unitSheet`、`unitSave`、`unitSend`、`unitOrder`

- [ ] 測試：四種來源的優先順序、草稿算未送、儲存不影響同仁與餘額、同仁重送後的提示、排序用於整張班表／單位檢視／簽核、非承接主管 403
- [ ] 實作，測試通過

### Task 3：送出、檢查、重新送出

**Interfaces — Produces:** `roster_unit_sheet_send(actor, unit, month, changes, base_key, hospital_action, approve_on_submit, reason) → {caseId, effective} | {status, error, problems}`；`roster_unit_sheet_check(version) → [{employeeId, date, kind, message}]`

- [ ] 測試：整張送出、取代前一份、已核准者須重簽、同仁不能取回、重疊／長假／餘額／請假／相同內容／過期 `baseKey`、清空已生效的人、停用班別、`roster_unit_submit` 併入晚到的送出
- [ ] 實作，測試通過

### Task 4：退回、餘額、通知、異動標示

- [ ] 測試：退回與取回後內容回到主管、同仁仍看得到班表、個別退回把內容還給同仁、已生效月份新排特休先保留、只通知有變動的同仁、`reviewMonth.changes`、`replaced` 標示、切換身分留下紀錄
- [ ] 實作；更新受規則改變影響的既有測試；全部資料庫測試通過

### Task 5：網站資料層與班表編輯頁

**Files:** Modify `web/lib/roster-approval.ts`、`roster-approval-db.ts`、`roster-days-off.ts`、`data-initialization.ts`、`web/app/roster/page.tsx`、`web/components/roster-draft-editor.tsx`；Create `web/lib/unit-sheet.ts`、`unit-sheet.test.ts`、`web/app/api/roster/sheet/route.ts`

- [ ] 測試：`parseApprovalPost` 接受四種操作並拒絕錯誤格式；整張班表的工時、人數、餘額、未排、異動計算
- [ ] 移除人員下拉選單、加「全單位排班」按鈕與「班別時間」列

### Task 6：滿版視窗、微調、送出確認

**Files:** Create `web/components/unit-sheet.tsx`、`unit-sheet-cell-dialog.tsx`、`unit-sheet-send-dialog.tsx`、`unit-sheet.module.css`、`shift-times-section.tsx`；Modify `web/components/roster-shift-form.tsx`

- [ ] 拖曳、點選連排、鍵盤、復原、排序、微調、送出確認、未儲存提醒

### Task 7：主管簽核

**Files:** Modify `web/components/roster-review-overview.tsx`、`roster-approvals.tsx`、`roster-approval-actions.tsx`、`approval-events.tsx`

- [ ] 標出異動格子、「已由新版取代」、重新送出會取代前一份的說明

### Task 8：驗證與上線

- [ ] `npm run typecheck`、`npm test`、`npm run build`、全部資料庫測試
- [ ] 1440／1024／390／320px、200% 字級、鍵盤，與示意圖逐張比對
- [ ] 更新 `docs/approval-workflow.md`、`docs/development-requirements.md`、`docs/architecture.md`（如有列出資料表）
- [ ] 正式環境套用前後比對班表、送出、簽核筆數與每人餘額；推送 `main`；確認 Vercel
