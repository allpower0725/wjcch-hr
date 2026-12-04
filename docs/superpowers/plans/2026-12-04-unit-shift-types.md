# 單位專屬班別與加給規則 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 系統管理者可設定預設及各單位的專屬班別，班表編輯依單位顯示班別，加給依班次工時採 18:00 或 16:00 起算，並匯入 CSV 初始班別。

**Architecture:** `hr.roster_shift_type` 新增 `shift_type_id` 主鍵與 `department_id`，每日班表以複合外鍵指向班別。單位的選單由 `hr.roster_shift_options(p_unit)` 決定。管理頁透過兩個 `SECURITY DEFINER` 函式讀寫。加給只在網頁端 `roster-calendar.ts` 計算。

**Tech Stack:** PostgreSQL 17（本機 Docker `wjcch`、Supabase `wjcch`），Next.js 16 App Router、React 19、UI SDK（`@ui-sdk/react`）、lucide-react、GSAP（沿用既有）、`pg`。新增 devDependency `tsx`，用 Node 內建 test runner 跑 TypeScript 單元測試。

**Spec:** `docs/superpowers/specs/2026-12-04-unit-shift-types-design.md`

## Global Constraints

- 代號格式 `^[A-Z][A-Z0-9:-]{0,11}$`；名稱 1–20 字；備註最多 100 字；每個班別 1–4 段時段；時段分鐘 `0 ≤ start < end ≤ 2879`（從當日 00:00 起算，次日以 +1440 表示），各段不可重疊。
- 單位專屬班別只能是工作班別；單位代號不可等於全院休假類別或舊版代號（R、L、X、OFF）。
- 代號建立後不可修改。
- 單位有任一啟用中的專屬工作班別才使用專屬清單，否則使用預設班別；預設班別至少保留一個啟用工作班別。
- 加給：班次總工時 ≤ 480 分鐘用 18:00–24:00 與 00:00–08:00；> 480 分鐘用 16:00–24:00 與 00:00–08:00；以整個班次判定。
- 時間 24 小時制，小時 00–23，分鐘 00/10/20/30/40/50；時區 `Asia/Taipei`。
- 介面全部使用 UI SDK；最小字級 `1rem`，主要欄位標籤 `1.125rem`；主要觸控目標 ≥ 48 × 48 CSS px；支援 320 CSS px 與 200% 文字放大。
- 動效沿用 `AnimatedMain` 與既有對話框，不新增 GSAP 動效；尊重 `prefers-reduced-motion`。
- 只異動 `hr` schema；新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`，`hr_web_pilot` 存在時才授予 admin 函式 EXECUTE。
- 班別寫入與班表儲存共用 `pg_advisory_xact_lock(8292,1)`。
- migration journal：`db_migrations.hr(version, checksum)`，checksum 為檔案 UTF-8 文字（換行正規化為 `\n`）的 SHA-256 hex。

## Review Focus

1. 單位從預設班別改用專屬班別後，既有草稿仍顯示原班別名稱與時段 → Task 2 的 `options_keep_referenced` 測試與 Task 1 的 `rosterShiftFor` 測試。
2. 預設與專屬清單都有代號 `D` 時，選單不出現重複值，編輯舊班次存成單位的 `D` → Task 1 的 `rosterShiftChoices` 測試、Task 2 的 `draft_save_prefers_selectable` 測試。
3. 跨月夜班（月底 N8 20:00–次日 08:00）的月結加給依整個班次判定再分月 → Task 1 的 `rosterMonthHours` 跨月測試。
4. 停用單位最後一個班別會改用預設；停用預設最後一個班別被拒 → Task 3 的 `last_default_kept` 與 `unit_falls_back` 測試。
5. 兩位管理者同時修改同一班別（revision 過期）回 409；儲存他單位的代號回 422 → Task 3 的 `stale_revision` 測試、Task 2 的 `draft_save_rejects_foreign_code` 測試。

---

### Task 1: 加給規則與班別顯示的網頁函式

**Files:**
- Modify: `web/package.json`（devDependency `tsx`；script `"test": "node --import tsx --test lib/*.test.ts"`）
- Modify: `web/lib/roster-draft.ts`（型別）
- Modify: `web/lib/roster-calendar.ts`
- Test: `web/lib/roster-calendar.test.ts`

**Interfaces:**
- Produces（`roster-draft.ts`）：
  - `RosterShiftType = { id: number; code: string; name: string; kind: "work" | "off"; legacy: boolean; departmentId: number | null; selectable: boolean; note: string | null; defaults: { start: number; end: number }[] }`
  - `RosterEntry` 增加選填 `shiftId?: number`
  - `rosterCodePattern = /^[A-Z][A-Z0-9:-]{0,11}$/`，`parseRosterEdit` 改用它
- Produces（`roster-calendar.ts`）：
  - `rosterHours(ranges: MinuteRange[]): { work: number; allowance: number }`：把 ranges 當作同一班次
  - `rosterMonthHours(days: Map<string, RosterDay> | undefined, month: string): { work: number; allowance: number }`
  - `rosterShiftFor(entry: RosterEntry, shifts: RosterShiftType[]): RosterShiftType | undefined`：先比 `shiftId`，再比代號（優先 `selectable`）
  - `rosterShiftChoices(shifts: RosterShiftType[], initial?: RosterEntry): RosterShiftType[]`：可選班別，加上 initial 的班別（僅限它不可選且代號未被可選班別占用時）
  - `rosterShiftTitle(shift)`：休假或舊版顯示 `name`；`name` 以 `code` 開頭顯示 `name`；否則 `` `${code} ${name}` ``
  - `rosterAllowanceNote = "加給：班次工時 8 小時以內為 18:00–次日 08:00；超過 8 小時為 16:00–次日 08:00。"`
  - `rosterEntrySummary` 改用 `rosterShiftFor`

- [ ] **Step 1: 安裝 tsx 並加 test script**

Run: `cd web; npm.cmd install --save-dev tsx`
Expected: `package.json` 與 `package-lock.json` 出現 `tsx`

- [ ] **Step 2: 寫失敗測試 `web/lib/roster-calendar.test.ts`**（`node:test` + `node:assert/strict`）

```ts
const h = (start: string, end: string, nextDay = false) =>
  ({ start: rosterMinutes(start, false), end: rosterMinutes(end, nextDay) })
test("allowance 18:00 rule up to 8 hours", () => {
  assert.deepEqual(rosterHours([h("16:00", "00:00", true)]), { work: 480, allowance: 360 })
  assert.deepEqual(rosterHours([h("00:00", "08:00")]), { work: 480, allowance: 480 })
  assert.deepEqual(rosterHours([h("08:00", "12:00"), h("18:00", "22:00")]), { work: 480, allowance: 240 })
  assert.deepEqual(rosterHours([h("08:00", "16:00")]), { work: 480, allowance: 0 })
})
test("allowance 16:00 rule over 8 hours", () => {
  assert.deepEqual(rosterHours([h("08:00", "20:00")]), { work: 720, allowance: 240 })
  assert.deepEqual(rosterHours([h("20:00", "08:00", true)]), { work: 720, allowance: 720 })
  assert.deepEqual(rosterHours([h("16:00", "08:00", true)]), { work: 960, allowance: 960 })
  assert.deepEqual(rosterHours([h("08:30", "12:30"), h("13:30", "21:30")]), { work: 720, allowance: 330 })
})
test("rosterMonthHours splits a month-end night shift after judging the whole shift", () => {
  // 2026-12-31 N8 20:00–次日 08:00：12 月 work 240、allowance 240；2027-01 work 480、allowance 480
})
test("rosterShiftFor prefers shiftId, then a selectable code match", () => { /* default D(id 4, selectable false) 與 unit D(id 40, selectable true) */ })
test("rosterShiftChoices never returns duplicate codes", () => { /* initial 為 default D、unit 有 D → 只回 unit D；initial 為已停用 Q → 回含 Q */ })
test("rosterShiftTitle", () => {
  // {code:"A",name:"A 班"}→"A 班"；{code:"D",name:"D班"}→"D班"；{code:"D",name:"日班"}→"D 日班"；{code:"R",kind:"off",name:"例假"}→"例假"
})
test("rosterCodePattern accepts P:6-10 and rejects 6-10", () => { /* B3、NB、P:5-9 通過；6-10、d8、ABCDEFGHIJKLM 不通過 */ })
```

月結測試用 `RosterDay` 物件（`employeeId`、`date`、`kind:"work"`、`code`、`note:null`、`segments`）組成 Map，分別呼叫 `"2026-12"` 與 `"2027-01"`。

- [ ] **Step 3: 確認測試失敗**

Run: `cd web; npm.cmd test`
Expected: FAIL（`rosterMonthHours`、`rosterShiftFor`、`rosterShiftChoices`、`rosterCodePattern` 未定義；allowance 數值不符）

- [ ] **Step 4: 實作上述 Interfaces**

`rosterHours`：先加總 work，`allowanceStart = work > 480 ? 960 : 1080`，再對每段、每個涵蓋的日曆日，累加與 `[day, day+480)`、`[day+allowanceStart, day+1440)` 的重疊。`rosterMonthHours`：對 Map 中每筆 work entry 取其 `segmentRanges`，加上「entry 日期相對月初的分鐘位移」，依整筆總工時決定 allowanceStart，再把 work 與 allowance 區段裁切到 `[月初, 下月初)` 後加總。

- [ ] **Step 5: 測試通過**

Run: `cd web; npm.cmd test`
Expected: PASS（7 tests）

- [ ] **Step 6: Commit**

```bash
git add web/package.json web/package-lock.json web/lib/roster-draft.ts web/lib/roster-calendar.ts web/lib/roster-calendar.test.ts
git commit -m "Apply the 16:00 allowance rule to shifts over eight hours"
```

---

### Task 2: Migration — 單位班別結構、回填與既有函式

**Files:**
- Create: `database/migrations/20261204HHMMSS_add_unit_shift_types.sql`（實際建立時間）
- Create: `database/tools/verify-unit-shift-types.sql`（只在交易中執行，結尾 `ROLLBACK`）

**Interfaces:**
- Produces（SQL）：
  - `hr.roster_shift_options(p_unit integer) RETURNS jsonb`：陣列元素 `{id, code, name, kind, legacy, departmentId, selectable, note, defaults:[{start,end}]}`；可選者依 `sort_order, code` 在前，其後為該單位任一 `roster_version` 已引用但不可選的班別
  - `hr.roster_shift_options() RETURNS jsonb`：相容版，回傳預設啟用工作班別、休假與舊版類別（形狀同上）
  - `hr.roster_unit_uses_own_shifts(p_unit integer) RETURNS boolean`
  - `hr.roster_resolve_shift(p_unit integer, p_code text, p_kind text) RETURNS bigint`：只找可選範圍，找不到回 NULL
  - `hr.roster_publish_shift_type_version(p_shift_type_id bigint, p_starts integer[], p_ends integer[], p_actor integer) RETURNS bigint`（取代 text 版本）
  - `roster_member_snapshot` 每日 JSON 增加 `shiftId`
- 驗證腳本執行方式：

```text
docker exec -i wjcch psql -X -w -v ON_ERROR_STOP=1 -U db_owner -d wjcch_db_test
  輸入：BEGIN; \i 的內容以 stdin 串接：migration 全文 → verify 全文 → ROLLBACK;
```

（PowerShell：`Get-Content -Raw migration, verify` 串接後加 `ROLLBACK;` 再導入 `docker exec -i`。）

- [ ] **Step 1: 寫驗證腳本**（每項以 `DO $$ ... RAISE EXCEPTION '<name> failed' ... $$` 斷言，開頭建立 fixture）

Fixture（交易內）：在部門 211 下新增合成部門 `U甲`、`U乙`，各一位 active 員工；為 `LTEST1001`（員工 566，系統管理者）插入 `hr.line_login_session(token_hash='\x01', created_at=now(), expires_at=now()+'1 hour', binding_id=<566 的有效 binding>)`；另為 `LTEST2001`（非管理者，597 若無 binding 則跳過 403 測試並 `RAISE NOTICE`）。

斷言：
- `backfill_complete`：`roster_day` 中 `shift_code IS NOT NULL` 者全部有 `shift_type_id`，且每筆 `roster_day_segments` 起訖彙總 md5 等於 migration 前（腳本開頭在 migration 前先存入暫存表；因此驗證腳本分兩段：`verify-before` 片段放在 migration 之前）
- `default_options`：`roster_shift_options(U甲)` 可選工作班別代號 = `A,B,D,E,N,PM,AM`，休假 `R,L` 可選，`X,OFF` 為不可選
- `own_list_switch`：插入 U甲 專屬班別 `D`（08:00–20:00，發布版本）後，U甲 可選工作班別只剩 `D`，U乙 不受影響
- `options_keep_referenced`：U甲 先以預設 `D` 存草稿一天，再建立專屬 `D` 後，選單包含預設 `D`（`selectable=false`）與專屬 `D`（`selectable=true`）
- `draft_save_prefers_selectable`：以代號 `D` 對該日儲存，結果 `shift_type_id` 為專屬 `D`
- `draft_save_keeps_original`：專屬清單沒有 `PM` 時，對原本已是預設 `PM` 的日期以代號 `PM` 儲存成功並保留預設 `PM`；對未排日期以 `PM` 儲存回 422
- `draft_save_rejects_foreign_code`：U乙 的專屬代號 `Q` 在 U甲 儲存回 422
- `preset_version_pinned`：發布專屬 `D` 新時段版本後，既有日期仍解析為舊時段
- `snapshot_has_shift_id`：`roster_member_snapshot` 每筆有 `shiftId`
- `detail_names`：`roster_approval_detail_before_packets` 的 `shift` 名稱來自 `shift_type_id`（以系統管理者呼叫）

- [ ] **Step 2: 執行，確認失敗**

Run: 只串接 verify（不含 migration）＋ `ROLLBACK;`
Expected: ERROR（`shift_type_id` 欄位或 `roster_shift_options(integer)` 不存在）

- [ ] **Step 3: 撰寫 migration**

依序：`SET LOCAL ROLE hr; SET LOCAL lock_timeout='10s'; SELECT pg_advisory_xact_lock(8292,1);` → 規格 §5.1–5.3 的欄位、限制、外鍵、索引 → §5.4 回填（版本 `shift_type_id` 依 `shift_code`；`roster_day.shift_type_id` 依 `shift_code`）→ 移除版本與時段的 `shift_code` → 重建 `roster_protect_shift_type_version` → 新 `roster_publish_shift_type_version(bigint,…)` 並 `DROP FUNCTION hr.roster_publish_shift_type_version(text,integer[],integer[])` → `roster_unit_uses_own_shifts`、`roster_resolve_shift`、兩個 `roster_shift_options` → 以最新 migration 原文為底改寫 `roster_draft_save_impl`（`20261202044141`）、`roster_copy_version_days`（同檔）、`roster_member_snapshot`（同檔）、`roster_approval_detail_before_packets`（同檔）、`roster_approval_detail`（`20261202012250`）、`roster_review_month`（`20261202012250`）、`admin_switch_draft`（`20261202012250`）→ 權限 → `RESET ROLE;`

`roster_draft_save_impl` 改法：輸入驗證中「代號存在」改為 `p_code IS NULL OR roster_resolve_shift(p_unit_id,p_code,p_kind) IS NOT NULL OR <所有 p_dates 在草稿中已是同代號>`；找到的 `shift_type_id` 寫入 `roster_day`；預設版本比對改用該班別的 `active_version_id`；保留舊版本的邏輯改以 `shift_type_id` 比對。其餘行為不變。

- [ ] **Step 4: 執行 migration＋verify，確認通過**

Run: 串接 verify-before 片段 → migration → verify → `ROLLBACK;`
Expected: 無 ERROR，最後輸出 `ROLLBACK`

- [ ] **Step 5: Commit**

```bash
git add database/migrations/*_add_unit_shift_types.sql database/tools/verify-unit-shift-types.sql
git commit -m "Scope roster shift types to scheduling units"
```

---

### Task 3: 班別設定的資料庫函式

**Files:**
- Modify: `database/migrations/20261204HHMMSS_add_unit_shift_types.sql`（尚未正式套用前仍可修改）
- Modify: `database/tools/verify-unit-shift-types.sql`

**Interfaces:**
- Produces：
  - `hr.admin_shift_types(p_login bytea) RETURNS jsonb` →
    `{ units: [{id, name, label, mode: "default"|"own", activeCount}], shifts: [{id, unitId, code, name, note, active, revision, sortOrder, segments:[{start,end}], usedDays}] }`；`unitId` 為 `null` 代表預設班別；`units` 為啟用且有直屬 active 員工的部門，`label` 規則同 `rosterWorkspaceQuery`（路徑去掉根節點，以「／」連接）
  - `hr.admin_shift_type_save(p_login bytea, p_request jsonb) RETURNS jsonb`，成功回傳與 `admin_shift_types` 相同形狀，失敗回 `{status, error, field?}`。`p_request.action`：
    - `create`：`{unitId: number|null, code, name, note, starts:number[], ends:number[]}`
    - `update`：`{id, revision, name, note, starts, ends}`（時段不同才發布新版本）
    - `setActive`：`{id, revision, active: boolean}`
    - `move`：`{id, revision, direction: "up"|"down"}`
    - `copyDefault`：`{unitId}`（僅在該單位使用預設班別時）
    - `revertDefault`：`{unitId}`（停用該單位全部專屬班別）
  - 錯誤碼：401 未登入、403 非系統管理者、404 找不到班別、409 revision 過期或範圍狀態已變、422 欄位不符（`field` 為 `code|name|note|segments`）

- [ ] **Step 1: 在 verify 腳本加斷言**
  - `admin_forbidden`：非管理者 session 呼叫兩函式回 `status=403`
  - `admin_create_validates`：代號 `6-10` → 422 `field=code`；代號 `R` → 422；重複代號 → 422；時段重疊 → 422 `field=segments`；5 段 → 422
  - `admin_create_ok`：U甲 建立 `P:6-10` 18:00–22:00，回傳中 U甲 `mode="own"`，該班別 `segments=[{1080,1320}]`
  - `admin_update_versions`：只改名稱不新增版本；改時段新增版本，且既有排班日期解析不變
  - `stale_revision`：以舊 `revision` 更新回 409
  - `unit_falls_back`：停用 U甲 唯一班別後 `mode="default"`，`roster_shift_options(U甲)` 回到預設
  - `last_default_kept`：依序停用預設工作班別，最後一個回 422
  - `copy_and_revert`：`copyDefault` 後 U甲 有 7 個啟用班別；`revertDefault` 後全部停用、`mode="default"`
  - `move_swaps`：`move up` 交換相鄰 `sortOrder`

- [ ] **Step 2: 執行 verify（含 migration），確認新斷言失敗**

Expected: ERROR `function hr.admin_shift_types(bytea) does not exist`

- [ ] **Step 3: 實作兩個函式**（`SECURITY DEFINER`、`SET search_path = pg_catalog`、`SET lock_timeout = '3s'`；以 `hr.line_login_identity` 與 `hr.has_system_admin_grant` 核對；寫入前取 `pg_advisory_xact_lock(8292,1)`；更新 `revision = revision + 1`、`updated_at`、`updated_by_employee_id`；時段變更呼叫 `roster_publish_shift_type_version(id, starts, ends, operator)`；授權依 Global Constraints）

- [ ] **Step 4: 執行 verify，確認全部通過**

Expected: 無 ERROR，輸出 `ROLLBACK`

- [ ] **Step 5: 回復腳本與往返測試**

Create: `database/tools/rollback-unit-shift-types.sql`（補償 SQL：拒絕已有單位班別被引用的狀態；移除新函式；還原 text 版 `roster_publish_shift_type_version`、`code` 主鍵、版本與時段 `shift_code`、原外鍵；移除新欄位；以 `20261202044141`、`20261202012250` 原文還原改寫過的函式；刪除 journal 列）

Run: 串接 migration → verify → rollback → `SELECT` 檢查 `roster_shift_type` 主鍵為 `code` → migration → verify → `ROLLBACK;`
Expected: 無 ERROR

- [ ] **Step 6: Commit**

```bash
git add database/migrations/*_add_unit_shift_types.sql database/tools/verify-unit-shift-types.sql database/tools/rollback-unit-shift-types.sql
git commit -m "Add administrator shift type settings functions"
```

---

### Task 4: 工具函式與 CSV 匯入腳本

**Files:**
- Modify: `database/tools/roster-web-pilot-functions.sql`（`roster_web_pilot_shift_options` 改呼叫 `hr.roster_shift_options(p_unit_id)`）
- Create: `database/tools/seed-unit-shift-types-2026-12.sql`
- Create: `database/tools/unseed-unit-shift-types-2026-12.sql`

**Interfaces:**
- Consumes：Task 2 的 `roster_publish_shift_type_version(bigint, integer[], integer[], integer)`
- 匯入腳本：`SET LOCAL ROLE hr`；以 `VALUES (單位名稱, 順序, 代號, 名稱, 備註, starts[], ends[])` 列出規格 §10 的 35 筆；找不到任一單位名稱、單位已有任何專屬班別、或代號已存在時 `RAISE EXCEPTION` 整批取消；`sort_order` 依順序 ×10；每筆發布一個版本（actor `NULL`）
- 回復腳本：刪除未被 `roster_day` 引用的匯入班別及其版本與時段，已被引用者設 `is_active=false`

- [ ] **Step 1: 寫匯入演練斷言**（附在 verify 腳本最後的獨立片段 `-- seed rehearsal`）：建立 6 個同名合成部門（病房組、護理安養組、門診組、呼吸照護組、小兒組、放射科）各一位 active 員工 → 執行 seed → 斷言各單位班別數 5/2/7/10/6/5、`呼吸照護組 N8` 為 `{1200,1920}`、`門診組 B` 備註「中間需打卡」、`小兒組` 無 `8-10`、`放射科 C` 為 `{510,750},{810,1290}` → 再執行一次 seed 必須失敗（用 `BEGIN … EXCEPTION` 捕捉）

- [ ] **Step 2: 執行，確認失敗**（seed 檔不存在）

- [ ] **Step 3: 撰寫 seed、unseed，並修改工具函式**

- [ ] **Step 4: 執行 migration → verify → seed rehearsal → unseed → `ROLLBACK;`**

Expected: 無 ERROR

- [ ] **Step 5: Commit**

```bash
git add database/tools/roster-web-pilot-functions.sql database/tools/seed-unit-shift-types-2026-12.sql database/tools/unseed-unit-shift-types-2026-12.sql database/tools/verify-unit-shift-types.sql
git commit -m "Prepare the surveyed unit shift types for import"
```

---

### Task 5: 班別設定的網頁資料層與 API

**Files:**
- Create: `web/lib/shift-types.ts`、`web/lib/shift-types.test.ts`
- Create: `web/lib/shift-types-db.ts`
- Create: `web/app/api/admin/shift-types/route.ts`
- Modify: `web/lib/roster-draft-db.ts`（本機模式改為 `hr.roster_shift_options($3)`）

**Interfaces:**
- Produces（`shift-types.ts`）：
  - 型別 `ShiftTypeUnit`、`ShiftTypeSetting`、`ShiftTypeOverview`（形狀同 Task 3）、`ShiftTypeResult = ShiftTypeOverview | { status: number; error: string; field?: "code" | "name" | "note" | "segments" }`
  - `ShiftTypeRequest`（Task 3 的六種 action 聯集，時段以 `starts`/`ends` 分鐘陣列表示）
  - `parseShiftTypeRequest(value: unknown): ShiftTypeRequest | undefined`（套用 Global Constraints 的格式與上限；不檢查重疊以外的資料庫狀態）
  - 常數 `shiftNameLimit = 20`、`shiftNoteLimit = 100`、`shiftSegmentLimit = 4`
- Produces（`shift-types-db.ts`）：`readShiftTypes(mode: RosterMode): Promise<ShiftTypeResult>`、`saveShiftType(mode: RosterMode, request: ShiftTypeRequest): Promise<ShiftTypeResult>`（cloud-pilot 用 `queryCloudPilot`；本機模式寫入時 `BEGIN READ WRITE … COMMIT`，同 `data-initialization-db.ts`）
- API：`POST /api/admin/shift-types`，body 為 `ShiftTypeRequest`；來源、`application/json`、登入、`role === "admin"` 檢查同 `app/api/admin/data-initialization/route.ts`；回應 `ShiftTypeResult`，狀態碼取 `status` 或 200，`Cache-Control: no-store`

- [ ] **Step 1: 寫失敗測試 `shift-types.test.ts`**

```ts
test("accepts a valid create request", () => {
  assert.ok(parseShiftTypeRequest({ action: "create", unitId: 5, code: "P:6-10", name: "P:6-10", note: null, starts: [1080], ends: [1320] }))
})
test("rejects bad codes, long names, overlapping or excess segments", () => {
  // code "6-10"、name 21 字、starts [480,600] ends [720,900]（重疊）、5 段、end 2880、start >= end → undefined
})
test("requires revision for update, setActive and move", () => { /* 缺 revision → undefined */ })
```

- [ ] **Step 2: Run `cd web; npm.cmd test` → FAIL（模組不存在）**
- [ ] **Step 3: 實作 `shift-types.ts`、`shift-types-db.ts`、route，並修改 `roster-draft-db.ts`**
- [ ] **Step 4: Run `cd web; npm.cmd test` → PASS；`npm.cmd run typecheck` → exit 0**
- [ ] **Step 5: Commit**

```bash
git add web/lib/shift-types.ts web/lib/shift-types.test.ts web/lib/shift-types-db.ts web/app/api/admin/shift-types/route.ts web/lib/roster-draft-db.ts
git commit -m "Add the shift type settings API"
```

---

### Task 6: 班表編輯與總覽使用單位班別

**Files:**
- Create: `web/components/shift-segment-fields.tsx`（自 `roster-draft-editor.tsx` 搬出 `TimeFields`、`TimePart`、`hours`、`minutes`，props 不變並 export）
- Modify: `web/components/roster-draft-editor.tsx`
- Modify: `web/components/roster-overview.tsx`

**Interfaces:**
- Consumes：Task 1 的 `rosterShiftChoices`、`rosterShiftFor`、`rosterMonthHours`、`rosterAllowanceNote`
- Produces：`TimeFields({ kind, index, date, segment, issueId, change })`（不變）

- [ ] **Step 1: 搬移 `TimeFields`／`TimePart` 至 `shift-segment-fields.tsx`，editor 改為 import；不改任何 JSX、class 或文字**
- [ ] **Step 2: `ShiftForm`**：`choices = rosterShiftChoices(shifts, initial)`；不可選的 initial 班別在選單標示「（已停用）」或「（原班別）」（`departmentId` 不同於單位時為原班別）；送出時 entry 帶 `shiftId: selected.id`；`code === "B"` 提示改為 `selected.departmentId === null && selected.code === "B"`；`selected.note` 有值時以 `shiftHelp` 顯示；加給說明改用 `rosterAllowanceNote`
- [ ] **Step 3: `RosterMonthlyHours` 改用 `rosterMonthHours(days.get(id), month)`；說明改為「跨月班次按實際工作日期分月。」＋ `rosterAllowanceNote`；`RosterDateDetails` 的精簡摘要改用 `rosterShiftFor` 取代號**
- [ ] **Step 4: 月曆格子 `dayBadge` 在 `P:6-10` 等長代號時不溢出**（CSS：`overflow-wrap: anywhere` 於 `.dayBadge`，最小字級維持 1rem）
- [ ] **Step 5: Run `cd web; npm.cmd test`、`npm.cmd run typecheck`、`npm.cmd run build` → 全部 exit 0**
- [ ] **Step 6: Commit**

```bash
git add web/components/shift-segment-fields.tsx web/components/roster-draft-editor.tsx web/components/roster-overview.tsx web/components/roster-draft.module.css
git commit -m "Show unit shift types in the roster editor"
```

---

### Task 7: 班別設定頁

**Files:**
- Modify: `web/lib/features.ts`（`shiftTypeSettingsFeature = { slug: "admin/shift-types", title: "班別設定", description: "設定預設與各單位的班別", icon: "clock", group: "admin" }`，加入 `Feature` 型別與 `featureForPath`）
- Modify: `web/components/portal.tsx`（管理服務顯示新卡片；`prefetch={false}` 清單加入）
- Create: `web/app/admin/shift-types/page.tsx`（結構同 `app/admin/data-initialization/page.tsx`，讀 `readShiftTypes`）
- Create: `web/components/shift-type-settings.tsx`、`web/components/shift-type-settings.module.css`

**Interfaces:**
- Consumes：Task 5 的 `ShiftTypeOverview`、`ShiftTypeRequest`、`POST /api/admin/shift-types`；Task 6 的 `TimeFields`；Task 1 的 `rosterHours`、`rangeLabel`、`durationLabel`
- `ShiftTypeSettings({ initial }: { initial: ShiftTypeOverview })`：client component，內部狀態為最新 overview 與所選範圍（`"default"` 或單位 id）

畫面依規格 §7.2–7.4：單位 `Select`（`presentation="auto"`，第一項「預設班別」），狀態說明，操作按鈕，班別卡片（容器查詢 ≥ 48rem 兩欄），已停用以 `Collapsible` 收合，新增／編輯 `Dialog`（`Field`、`Input`、`Textarea`、`TimeFields`），停用最後一個與改回預設用 `AlertDialog` 確認。按鈕用 `buttons.basic` 與 `data-tone`（primary／neutral／danger）並配 lucide 圖示（Plus、Pencil、EyeOff/Eye、ArrowUp、ArrowDown、Copy、RotateCcw、X、Save）。等待中用 `LoadingFeedback`。錯誤依 `field` 綁到對應 `Field` 的 `invalid` 與 `FieldError`，送出失敗後聚焦第一個錯誤欄位。

- [ ] **Step 1: 實作 features、portal、page、元件與樣式**
- [ ] **Step 2: Run `cd web; npm.cmd run typecheck`、`npm.cmd run build` → exit 0**
- [ ] **Step 3: Commit**

```bash
git add web/lib/features.ts web/components/portal.tsx web/app/admin/shift-types/page.tsx web/components/shift-type-settings.tsx web/components/shift-type-settings.module.css
git commit -m "Add the administrator shift type settings page"
```

---

### Task 8: 本機整合驗收與文件

**Files:**
- Modify: `docs/development-requirements.md`（§3.2 加單位班別與加給規則；§2.5 加入班別設定頁按鈕清單）
- Modify: `web/README.md`（部署順序、匯入與回復）
- Modify: `database/README.md`（§班別時段版本：新簽章、單位範圍、回復腳本）

- [ ] **Step 1: 將 migration 正式套用到 `wjcch_db_test`**：串接 migration 全文與 `INSERT INTO db_migrations.hr(version,checksum) VALUES ('<檔名去 .sql>','<sha256>');`，以 `psql -1` 執行；再跑一次 verify（交易內，結尾 ROLLBACK）
Expected: journal 最新版本為新檔；verify 無 ERROR
- [ ] **Step 2: 啟動本機開發伺服器（`HR_LINE_TEST=1`）並以 `LTEST1001` 登入**，用內建瀏覽器檢查：班別設定頁全部操作；班表編輯的選單（合成單位使用預設 → 建立專屬後只剩專屬）；320 CSS px、200% 文字放大、鍵盤、手機尺寸觸控選單；`read_console_messages` 無錯誤
- [ ] **Step 3: 清理本機測試資料**：停用或刪除驗收時建立的合成單位班別（未被引用者刪除）
- [ ] **Step 4: 更新三份文件**
- [ ] **Step 5: Commit**

```bash
git add docs/ web/README.md database/README.md
git commit -m "Document unit shift types and the allowance rule"
```

---

### Task 9: 正式部署與驗證

- [ ] **Step 1: 正式庫套用前檢查與備份**：唯讀查詢 `db_migrations.hr` 最新版本為 `20261202082201_open_line_employee_enrollment`；以 `execute_sql` 匯出五張表（`roster_shift_type`、`roster_shift_type_version`、`roster_shift_type_segment`、`roster_day`、`roster_shift_segment`）為 JSON 存到 `.local/database/unit-shift-types/backup-<時間>.json`，並記錄每日班次起訖彙總 md5
- [ ] **Step 2: 套用 migration**：`apply_migration`（name `add_unit_shift_types`），內容為 migration 全文加 journal `INSERT`
Expected: 成功；`db_migrations.hr` 出現新版本且 checksum 與本機相同；起訖 md5 與 Step 1 相同；80 筆 `roster_day` 皆有 `shift_type_id`
- [ ] **Step 3: 套用 `roster-web-pilot-functions.sql`**（`execute_sql`），以 `SET ROLE hr_web_pilot` 無法模擬時改查函式原文確認呼叫 `roster_shift_options(p_unit_id)`；`get_advisors(security)` 無新增警示
- [ ] **Step 4: `git push origin main`**；`list_deployments` 確認最新 production 部署的 `githubCommitSha` 等於 HEAD 且 `state = READY`
- [ ] **Step 5: 匯入 CSV**：`execute_sql` 執行 `seed-unit-shift-types-2026-12.sql`；查詢 6 單位班別數 5/2/7/10/6/5 與 35 筆時段
- [ ] **Step 6: 線上唯讀檢查**：內建瀏覽器開正式站（使用者自行登入 LINE），開「班別設定」與「班表編輯」確認畫面與選單；不送出任何資料
- [ ] **Step 7: 交付驗收**：回報實際套用的環境、異動與結果，附規格 §14 的驗收項目
