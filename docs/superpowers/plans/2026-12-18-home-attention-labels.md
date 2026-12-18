# 首頁卡片關注標籤（第一步）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 首頁卡片有待處理件數時在右上角顯示紅色浮動標籤，「主管簽核」為四個分頁待處理件數的合計。

**Architecture:** 純函式 `lib/home-attention.ts` 負責合計與解析；`lib/home-attention-db.ts` 以主管簽核既有的四項讀取算出件數；`GET /api/home-attention` 回傳 `{ approvals?: number }`。首頁以 client provider 在背景讀取並分給兩區卡片，`HomeServices` 在卡片上畫標籤與螢幕閱讀器文字。不改資料庫與主管簽核頁。

**Tech Stack:** Next.js 16 Route Handler、React 19、GSAP 3 + `@gsap/react`、node:test

**Spec:** `docs/superpowers/specs/2026-12-18-home-attention-labels-design.md`

## Global Constraints

- 標籤：實心紅底 `#db2828`、白色粗體數字、字級 `1rem`、等寬數字；個位數圓形、多位數膠囊形；件數 0 不顯示，數字不縮寫。
- 標籤 `aria-hidden="true"`；卡片標題內加 `.sr-only` 的「，待處理 N 件」；不使用 `aria-live`。
- 讀取間隔至少 30 秒；任一項讀不到就不回傳該卡件數；網路失敗保留目前顯示。
- 件數依身分切換後的身分（沿用 `rosterApproval`、`approvalCases` 的切換處理）。
- 動效：出現約 0.35 秒、件數變動約 0.3 秒，`gsap.matchMedia` 判斷 `prefers-reduced-motion`，以 `useGSAP` 卸載清理。
- 不異動資料庫、主管簽核頁與排程發信。
- Commit 訊息沿用近期英文主旨風格，結尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

- API 回傳的 JSON 有負數、小數、字串或未知鍵：client 只接受已知卡片的非負整數，其餘忽略。→ Task 1 `parses only known non-negative counts`。
- 四項之一失敗（503）或沒有主管簽核權（canOpen false、403）：不回傳件數，標籤不顯示。→ Task 1 `adds nothing when a part is missing`。
- 件數由有變 0：標籤消失，螢幕閱讀器文字一併移除。→ Task 3 瀏覽器檢查。
- 320 px、200% 文字放大時標籤不造成橫向捲動，也不擋住卡片文字。→ Task 3 瀏覽器檢查。
- 拖曳排序與鍵盤排序時標籤隨卡片移動，排序朗讀不含件數。→ Task 3 瀏覽器檢查。

---

### Task 1: 件數合計與解析

**Files:**
- Create: `web/lib/home-attention.ts`
- Test: `web/lib/home-attention.test.ts`

**Interfaces:**
- Produces: `type AttentionSlug = "approvals"`；`type HomeAttention = Partial<Record<AttentionSlug, number>>`；`approvalsAttention(parts: { roster: WaitingMonth[] | null; corrections: number | null; leave: number | null; profile: number | null }): number | null`（任一為 null 回傳 null）；`parseHomeAttention(value: unknown): HomeAttention`；`attentionText(count: number): string` 回傳 `，待處理 ${count} 件`。

- [ ] **Step 1: 寫測試**：`sums the four tabs`（roster `[{month:"2027-01",count:2},{month:"2027-02",count:1}]`、3、0、4 → 10）、`adds nothing when a part is missing`（任一 null → null）、`parses only known non-negative counts`（`{approvals:5, other:2}` → `{approvals:5}`；`-1`、`1.5`、`"3"`、`null`、陣列 → `{}`）、`names the count for screen readers`（12 → `，待處理 12 件`）。
- [ ] **Step 2:** `npm test` 預期失敗（模組不存在）。
- [ ] **Step 3:** 實作，合計沿用 `rosterWaitingTotal`。
- [ ] **Step 4:** `npm test` 全部通過。

### Task 2: 讀取件數的介面

**Files:**
- Create: `web/lib/home-attention-db.ts`、`web/app/api/home-attention/route.ts`

**Interfaces:**
- Consumes: Task 1 的 `approvalsAttention`、`HomeAttention`。
- Produces: `readHomeAttention(mode: RosterMode): Promise<HomeAttention>`；`GET /api/home-attention` → 200 `HomeAttention`，`Cache-Control: no-store`；非 roster 模式或 `!canUseRosterDrafts` → 404。

- [ ] **Step 1:** `readHomeAttention` 同時呼叫 `rosterApproval<ReviewIndex>(mode, { action: "reviewUnits", month: 台北下個月 })` 與三個 `approvalCases(mode, { action: "approvalInbox", type })`（`punch_correction`、`leave`、`profile_change`），各自 `.catch(() => null)`；`reviewUnits` 有錯或 `canOpen` 為 false → `{}`；否則以 `approvalsAttention` 算出，null 時 `{}`。
- [ ] **Step 2:** Route Handler 以 `lineTestMode(request.headers)` 判斷模式，例外時回 `{}`。
- [ ] **Step 3:** `npm run typecheck` 通過。

### Task 3: 首頁標籤

**Files:**
- Create: `web/components/home-attention.tsx`
- Modify: `web/components/home-services.tsx`、`web/components/portal.tsx`、`web/app/globals.css`

**Interfaces:**
- Consumes: Task 1 的 `parseHomeAttention`、`attentionText`、`HomeAttention`；Task 2 的 `GET /api/home-attention`。
- Produces: `HomeAttentionProvider({ enabled, children })`、`useHomeAttention(): HomeAttention`。

- [ ] **Step 1:** Provider：`enabled` 為 true 時於掛載、`visibilitychange`（轉為 visible）、`pageshow`（`persisted`）讀取，間隔至少 30 秒，`no-store`，`AbortController` 在卸載時取消。
- [ ] **Step 2:** `Dashboard` 以 `<HomeAttentionProvider enabled={showRosterApproval}>` 包住兩區卡片。
- [ ] **Step 3:** `HomeServices` 依 slug 取件數，`h3` 內加 `.sr-only` 文字，卡片內加 `AttentionLabel`（GSAP 出現與變動動效）。
- [ ] **Step 4:** CSS：`.feature-card { position: relative }`；`.feature-attention` 跨在右上角（`inset-block-start: -0.7rem; inset-inline-end: -0.6rem`），白色外圈、`pointer-events: none`；強制色彩加 `CanvasText` 描邊。
- [ ] **Step 5:** `npm run typecheck`、`npm test`、`npm run build` 通過；瀏覽器檢查 Review Focus 的版面與排序項目。

### Task 4: 文件、推送與上線

**Files:**
- Modify: `docs/development-requirements.md`（§2.4 新增關注標籤規則，§2.6 註明紅色例外）

- [ ] **Step 1:** 更新文件。
- [ ] **Step 2:** Commit 並推送 `main`。
- [ ] **Step 3:** 確認 Vercel 正式部署 READY，線上 `/api/home-attention` 未登入時不洩漏資料。
