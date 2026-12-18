# 首頁關注標籤第二步實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 依核准的規則，讓請假/調班、補打卡、我的班表、我的資料、全院行事曆、卡機名單查核與發信紀錄卡片顯示關注標籤。

**Architecture:** 一個 migration 新增「已看過」資料表與計數函式，身分切換的分派函式多一個唯讀動作。`GET /api/home-attention` 合併主管簽核（第一步）與新函式的件數，`POST /api/home-attention` 記錄開啟全院行事曆。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16 Route Handler、node:test

**Spec:** [docs/superpowers/specs/2026-12-18-home-attention-card-rules-design.md](../specs/2026-12-18-home-attention-card-rules-design.md)

## Global Constraints

- 只異動 schema `hr`：先 `wjcch_db_test`，再 Supabase `tbulauezaixdjzdcqsem`，結尾寫入 `db_migrations.hr`（版本為檔名去掉 `.sql`，checksum 為檔案 sha256）。
- 卡片代碼即件數的鍵：`approvals`、`profile`、`corrections`、`leave`、`roster`、`calendar`、`admin/punch-roster`、`admin/email-log`。
- 行事曆的起算時間 `2026-12-18 12:00+08`；退回的期限 30 天；班表提醒從截止前 7 天起。
- 標籤外觀、朗讀文字與動效不變。

## Review Focus

- 退回後已重新送出的案件不再算（`previous_case_id` 指向它）。
- 同一天的補打卡班次與退回申請只算 1 件。
- 自己修改的行事曆內容不算；刪除的不算。
- 身分切換已結束時，個人卡片不顯示標籤，其他卡片照常。
- 非系統管理者讀不到管理卡片的件數。

---

### Task 1: Migration 與資料庫測試

**Files:**
- Create: `database/migrations/20261218180000_add_home_attention_counts.sql`
- Create: `database/tests/test_home_attention.py`
- Create: `database/tools/rollback-home-attention.sql`

**Interfaces:**
- Produces: `hr.home_attention_counts(p_personal integer, p_own integer, p_due_day integer) RETURNS jsonb`：`p_personal` 算 `corrections`、`leave`、`roster`，`p_own` 算 `profile`、`calendar`，系統管理者另有 `admin/punch-roster`、`admin/email-log`；傳 NULL 的部分省略。
- Produces: `hr.my_home_attention(p_login bytea, p_due_day integer, p_personal boolean) RETURNS jsonb`（401 或件數）。
- Produces: `hr.my_calendar_seen(p_login bytea) RETURNS jsonb`（`{ "seen": true }` 或 401）。
- Produces: 分派函式動作 `{"action": "homeAttention"}` 回傳驗收對象的 `corrections`、`leave`、`roster`。

- [ ] 依 spec 第 2 節寫測試：每張卡片的計入與排除（含 Review Focus 各項）、權限撤銷、401。
- [ ] 套用 migration 到 `wjcch_db_test`，執行 `test_home_attention.py` 與 `test_admin_identity_switch.py` 通過。

### Task 2: 網頁

**Files:**
- Modify: `web/lib/home-attention.ts`、`web/lib/home-attention.test.ts`
- Modify: `web/lib/home-attention-db.ts`、`web/app/api/home-attention/route.ts`
- Modify: `web/components/home-attention.tsx`、`web/components/portal.tsx`、`web/app/page.tsx`、`web/app/calendar/page.tsx`

- [ ] `attentionSlugs` 加入上列代碼；`parseHomeAttention` 測試涵蓋管理卡片代碼。
- [ ] `readHomeAttention` 合併主管簽核、`hr.my_home_attention`，身分切換時加上 `homeAttention`。
- [ ] `POST /api/home-attention`（同源、JSON `{ "seen": "calendar" }`）呼叫 `hr.my_calendar_seen`。
- [ ] 首頁對可使用班表資料的同仁啟用讀取；全院行事曆頁面載入後送出一次已看過。
- [ ] `npm test`、`npm run typecheck`、`npm run build` 通過，本機瀏覽器確認標籤與歸零。

### Task 3: 文件與上線

- [ ] 更新 `docs/development-requirements.md` §2.4 與 `database/README.md`。
- [ ] Supabase 套用並寫入 journal，推送 `main`，確認 Vercel 部署完成。
