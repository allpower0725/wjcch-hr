# 主管簽核「班表」分頁案件清單實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 班表分頁改為跨月份的「待我處理／知會／最近處理」清單，點進去再看單位月曆；四個分頁的清單卡片統一為整張可點選。

**Architecture:** 一個 migration 新增 `hr.roster_review_inbox`，分派函式與身分切換白名單多一個唯讀動作 `reviewInbox`，案件可開啟的範圍加入本人退回過的案件。網頁以共用的 `ApprovalCardList` 呈現四個分頁的清單；班表分頁的首頁、可送出單位明細與案件明細分開組合。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16、React 19、UI SDK、node:test

**Spec:** [docs/superpowers/specs/2026-12-18-roster-approval-inbox-design.md](../specs/2026-12-18-roster-approval-inbox-design.md)

## Global Constraints

- 只異動 schema `hr`：先 `wjcch_db_test`，再 Supabase `tbulauezaixdjzdcqsem`，寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`，checksum 為檔案 sha256）；套用後比對函式 md5。
- 知會與最近處理的期間皆為 30 天；待我處理不含知會。
- 通知信連結 `/approvals?month=YYYY-MM&case=ID&from=inbox` 與 `/approvals?month=YYYY-MM&unit=ID#review-stage-title` 必須可用。
- 卡片連結的可讀名稱只含標題；箭頭 `aria-hidden`；觸控目標至少 48 × 48 CSS px；最小字級 `1rem`。
- Commit 訊息沿用近期英文主旨風格，結尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

- 同一單位同月同時有可送出的新一批與等本人簽核的前一批：待我處理只列案件（與 `roster_review_waiting` 相同），件數一致。→ Task 1 `test_inbox_matches_waiting_counts`。
- 本人退回的案件在最近處理可點開；未處理過的人仍不可開。→ Task 1 `test_returned_case_opens_for_returner_only`。
- 通知信的單位連結在該批已送出後才打開：明細頁顯示目前狀態與「查看簽核紀錄」，不報錯。→ Task 2 瀏覽器檢查。
- 超過 30 天的知會不列在清單，但直接開啟案件連結仍可看。→ Task 1 `test_old_notices_leave_the_list`。
- 卡片在 320 px 與 200% 文字放大時標題、標籤與箭頭不重疊、不橫向捲動。→ Task 3 瀏覽器檢查。

---

### Task 1: Migration 與資料庫測試

**Files:**
- Create: `database/migrations/20261218200000_list_roster_approvals_across_months.sql`
- Create: `database/tests/test_roster_review_inbox.py`
- Create: `database/tools/rollback-roster-review-inbox.sql`

**Interfaces:**
- Produces: `hr.roster_review_inbox(p_actor integer) RETURNS jsonb`，`{waiting, notices, recent}`：
  - `waiting` 項目為 `{kind:"unit", unitId, unit, month, batchSize, received, total, since, late}` 或 `{kind:"case", ...hr.roster_approval_card, sourceUnits, at}`，依 `since`／`submittedAt` 由舊到新。
  - `notices` 項目為案件卡片加 `at`（知會送達時間），由新到舊。
  - `recent` 項目為案件卡片加 `at`、`lastAction`（`submit`／`approve`／`return`），由新到舊，只含 `hr.roster_review_case_access` 為真的案件。
- Produces: `hr.roster_approval_request` 動作 `{"action":"reviewInbox"}`；`hr.admin_identity_switch_request` 唯讀白名單含 `reviewInbox`。

- [ ] 測試：`test_inbox_matches_waiting_counts`（待我處理件數等於 `roster_review_waiting` 合計，跨兩個月份、送出後移到上層）、`test_inbox_lists_by_time`、`test_recent_lists_what_the_actor_did`（送出、核准、退回各一，`lastAction` 正確）、`test_old_notices_leave_the_list`、`test_returned_case_opens_for_returner_only`、`test_inbox_is_read_only_through_the_request`（ACL 為空）、身分切換讀取 `reviewInbox`。
- [ ] 套用到 `wjcch_db_test`，執行新測試與 `test_roster_review_waiting.py`、`test_roster_aggregation.py`、`test_admin_identity_switch.py` 通過。

### Task 2: 班表分頁清單與明細

**Files:**
- Modify: `web/lib/roster-approval.ts`、`web/lib/roster-approval.test.ts`、`web/lib/roster-approval-db.ts`
- Create: `web/components/roster-approvals.tsx`
- Modify: `web/components/roster-review-overview.tsx`、`web/app/approvals/page.tsx`、`web/components/roster-approval-actions.tsx`、`web/components/roster-approval.module.css`

**Interfaces:**
- Consumes: Task 1 的 `reviewInbox` 回應。
- Produces: 型別 `ReviewInbox`、`InboxUnit`、`InboxCase`；`rosterInboxWaiting(inbox: ReviewInbox): number`；`RosterApprovals({ inbox })`、`RosterUnitStage`（可送出單位摘要卡）。

- [ ] `rosterInboxWaiting` 測試後實作；`reviewInbox` 列為唯讀。
- [ ] 分頁首頁改讀 `reviewInbox`，移除月份導覽、單位選單、「其他月份待處理」與首頁月曆。
- [ ] `?month&unit` 為可送出單位明細，`?case` 為案件明細，返回 `/approvals?type=roster`。
- [ ] `npm test`、`npm run typecheck` 通過。

### Task 3: 四個分頁共用可點選卡片

**Files:**
- Create: `web/components/approval-card-list.tsx`、`web/components/approval-card-list.module.css`
- Modify: `web/components/correction-approvals.tsx`、`web/components/leave-approvals.tsx`、`web/components/profile-approvals.tsx`、`web/components/roster-approvals.tsx`

**Interfaces:**
- Produces: `ApprovalCardList({ id, title, items, empty })`，`items: ApprovalListItem[]`，`ApprovalListItem = { key, href, Icon, title, badges?, meta, warning? }`。

- [ ] 四個分頁改用共用元件；整張卡片可點、箭頭、滑過與焦點樣式、強制色彩模式。
- [ ] 本機瀏覽器檢查 320 px、200% 文字放大、鍵盤操作。

### Task 4: 文件與上線

- [ ] 更新 `docs/development-requirements.md` §2.5、§3.2、§3.5 與 `docs/approval-workflow.md`。
- [ ] `npm run build` 通過；Supabase 套用並寫入 journal、比對 md5；推送 `main`；確認 Vercel 部署完成。
