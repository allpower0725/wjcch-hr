# Gmail 發信通知排程（第 1 步：發信排程與信件）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每小時找出輪到某人處理的簽核與確認事項，以 Gmail 寄給有電子郵件的負責人，同一件事同一人只寄一次，結果記在資料庫。

**Architecture:**
- 資料庫新增三張表（檢查、信件、通知）與三個函式：`hr.email_due_items()` 依現有簽核與班表資料即時算出等待中的事項；`hr.email_dispatch_begin` 比對通知紀錄、領取要寄的信；`hr.email_dispatch_finish` 寫回結果。既有物件一律不改。
- 網頁新增排程網址 `/api/cron/email-notifications`，Vercel Schedules 每小時以 GET 呼叫，`CRON_SECRET` 驗證；流程為「Gmail 登入檢查 → begin → 逐封組信寄出 → finish」。
- 組信是純函式，寄送以 nodemailer 走 Gmail SMTP，QR Code 以 `qrcode` 產生 PNG 內嵌；本機沒有 Gmail 變數時把信存到 `.local/email-outbox/`。

**Tech Stack:** PostgreSQL（schema `hr`）、pytest + psycopg、Next.js 16 Route Handler、nodemailer、qrcode、node:test、Vercel Schedules

**Spec:** `docs/superpowers/specs/2026-12-18-email-notifications-design.md`（第 5–7、9–11 節；第 8 節發信紀錄頁屬第 2 步，另寫計畫）

## Global Constraints

- 只異動 schema `hr`：先 `wjcch_db_test`（`docker exec -i wjcch psql -X -w -U db_owner -d wjcch_db_test -v ON_ERROR_STOP=1 -1`），再 Supabase `tbulauezaixdjzdcqsem`（`apply_migration`，結尾以 `RESET ROLE; SET LOCAL ROLE db_owner;` 寫入 `db_migrations.hr`，版本為檔名去掉 `.sql`，checksum 為檔案 sha256）。
- migration 以 `SET LOCAL ROLE hr; SET LOCAL lock_timeout = '10s';` 開頭、`RESET ROLE;` 結尾。不修改任何既有資料表、函式與資料。
- 新表開 RLS、不授權；新函式撤銷 PUBLIC 與 `anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel`、`hr_web_pilot` 的權限，只把 `email_dispatch_begin`、`email_dispatch_finish` 的 EXECUTE 授權給 `hr_web_pilot`。
- 收件人：`employment_status IN ('active', 'on_leave')`，地址為 `lower(btrim(email))`，空字串視為沒有。
- 重試上限 3 次；「寄送中」超過 30 分鐘視為失敗並計一次。
- 寄件人 `WJCCH 人資工作台 <GMAIL_USER>`；`GMAIL_APP_PASSWORD` 去除所有空白後使用。三個變數的值不得寫入程式、紀錄、錯誤訊息或回應。
- 首頁網址為 `https://${HR_LINE_PILOT_HOST}`（正式環境 `https://web-three-coral-4cwibhtp88.vercel.app`），信中連結一律是完整網址。
- 時間以 `Asia/Taipei`、24 小時制顯示，日期格式沿用 `rosterDateLabel`（例：`12/20（五）`）。
- 信中不放身分證號、請假說明、調班說明、補申請原因、退回原因與特休餘額；代班確認不出現假別。
- Commit 訊息沿用近期英文主旨風格，結尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

- Vercel 重複送達或兩次檢查同時執行：第二次領不到已在寄送中的信，同一封不會寄兩次。→ Task 1 `test_concurrent_runs_claim_once`。
- 寄送失敗後案件已被處理：下次檢查不再重試，也不寄。→ Task 1 `test_handled_items_are_not_sent`。
- 應用程式密碼錯誤或過期：整次記為失敗並寫明原因，不領取任何通知、不消耗重試次數；改好後下一次照常寄出。→ Task 1 `test_gmail_failure_claims_nothing`、Task 3 `stops before begin when Gmail refuses the login`。
- 姓名或單位含 `<`、`&` 等字元：HTML 正確跳脫，純文字版照原樣。→ Task 2 `escapes names in the HTML`。
- 員工信箱格式錯誤或已不存在：該封記為失敗，原因為「收件地址無效」，其他人的信照寄。→ Task 2 `explains failures in Chinese`、Task 3 `records one failure and keeps sending`。

---

### Task 1: 資料庫

**Files:**
- Create: `database/migrations/20261218120000_add_email_notifications.sql`
- Create: `database/tools/rollback-email-notifications.sql`
- Create: `database/tests/test_email_notifications.py`

**Interfaces:**
- Produces:
  - `hr.email_run(run_id bigint identity PK, trigger text CHECK IN ('schedule','manual'), triggered_by integer → employee NULL, started_at timestamptz DEFAULT statement_timestamp(), finished_at timestamptz, found integer, sent integer, failed integer, no_email integer, failure text CHECK char_length ≤ 500)`；CHECK `(trigger = 'manual') = (triggered_by IS NOT NULL)`、`finished_at >= started_at`。
  - `hr.email_message(message_id bigint identity PK, run_id → email_run, recipient_id → employee, address varchar(100), subject text ≤ 200, status text CHECK IN ('sending','sent','failed') DEFAULT 'sending', error text ≤ 500, created_at timestamptz DEFAULT statement_timestamp(), sent_at timestamptz, provider_id text)`；索引 `(created_at DESC)`、`(status, created_at)`。
  - `hr.email_notification(notification_id bigint identity PK, event_key text, recipient_id → employee, kind text CHECK IN ('punch_correction','leave','shift_swap','profile_change','roster_approve','roster_send','leave_confirm','swap_confirm'), case_id bigint, item jsonb, status text CHECK IN ('queued','sent','failed','no_email'), attempts smallint DEFAULT 0 CHECK 0–3, message_id → email_message NULL, first_seen_at timestamptz DEFAULT statement_timestamp(), updated_at timestamptz DEFAULT statement_timestamp(), UNIQUE (event_key, recipient_id))`；索引 `(status)`、`(recipient_id)`。
  - `hr.email_due_items() RETURNS TABLE(event_key text, recipient_id integer, kind text, case_id bigint, item jsonb)`，STABLE。
  - `hr.email_dispatch_begin(p_login bytea, p_failure text DEFAULT NULL) RETURNS jsonb`，SECURITY DEFINER。
  - `hr.email_dispatch_finish(p_run bigint, p_results jsonb) RETURNS jsonb`，SECURITY DEFINER。
  - 事項 `item` 的形狀（Task 2 依此組信）：
    `{"key", "kind", "caseId": "123" | null, "path": "/approvals?...", "applicant": 姓名 | null, "unit": 單位名稱, "submittedAt": timestamptz | null, "details": {...}}`。`details` 依類型如下：
    - `punch_correction`：`hr.punch_correction_card` 的 `date`、`shift`、`inAt`、`outAt`。
    - `leave`：`hr.leave_request_card` 的 `type`、`startsAt`、`endsAt`、`minutes`、`late`、`substitute`。
    - `shift_swap`、`swap_confirm`：`date`、`targetDate`、`target`（對象姓名）。
    - `profile_change`：`section`。
    - `roster_approve`：`month`（`YYYY-MM`）、`units`（送審單位名稱陣列）。
    - `roster_send`：`unitId`、`month`、`member`（送出個人班表的同仁姓名，一筆一人；Task 2 合併成一張卡）。
    - `leave_confirm`：`shifts: [{date, day}]`，`day` 為 `hr.roster_day_label(after_day)`，只列這位代班人的日子，不含 `type`。
  - `email_dispatch_begin` 成功回傳 `{"runId": "12", "found": n, "noEmail": n, "failure": null, "messages": [{"messageId": "5", "to": "a@b.tw", "name": "王小明", "items": [item, ...]}]}`（信件與事項依收件人姓名、送出時間排序）；傳入 `p_failure` 時只記一筆已結束的失敗檢查並回傳 `messages: []`、`failure`。`p_login` 無效回 `{"status": 401, "error": "請重新登入。"}`，不是系統管理者回 `{"status": 403, "error": "此功能限系統管理者使用。"}`。
  - `email_dispatch_finish` 收 `[{"messageId": "5", "ok": true, "subject": "...", "providerId": "<...>"} | {"messageId": "6", "ok": false, "subject": "...", "error": "..."}]`，回傳 `{"runId", "found", "sent", "failed", "noEmail", "failure"}`。

**事件判定（`email_due_items`）：**

| kind | 來源 | event_key | path |
|---|---|---|---|
| `punch_correction`／`leave`／`shift_swap`／`profile_change` | `approval_case` 為 `submitted`，步驟 `action = 'approve'`、`status = 'waiting'`，前面沒有等待中的 `approve`／`confirm`（同 `approvalInbox`），且 `hr.roster_approval_step_active(...)` 為真、`block_reason` 為空 | `case:<case_id>:<position>` | corrections／leave／leave／profile 對應 `/approvals?type=…&case=` |
| `leave_confirm`／`swap_confirm` | 同上但 `action = 'confirm'`、`status = 'waiting'`（不看前面的關卡，確認關平行） | 同上 | `/leave?case=` |
| `roster_approve` | `hr.roster_approval_step` 中 `status = 'waiting' AND action = 'approve'` 的每位簽核人，逐一取 `hr.roster_review_pending(人, NULL)` 的案件；`details.units` 取 `hr.roster_review_case_units(case_id)` 的單位名稱 | `roster_case:<case_id>:<目前關卡 position>` | `/approvals?month=YYYY-MM&case=<id>&from=inbox` |
| `roster_send` | `hr.approval_active_assignments()` 的每位主管 × 有 `submitted` 且未入案送出的（單位, 月份），`hr.roster_unit_stage(人, 單位, 月)->>'status' = 'ready'` 時，`hr.roster_unit_batch(單位, 月)` 每筆 | `roster_submission:<submission_id>` | `/approvals?month=YYYY-MM&unit=<單位>` |

**Begin 的流程：** `pg_advisory_xact_lock(8294, 0)` → 寄送中超過 30 分鐘的信改為 `failed`（錯誤「寄送逾時，未收到結果」），其通知 `attempts + 1`、`failed` → 建立檢查紀錄 → 合併 `email_due_items()` 與收件人地址，upsert 通知：
- 新事項：有地址為 `queued`，沒地址為 `no_email`。
- 既有 `no_email` 且現在有地址：改為 `queued`。
- 既有 `failed` 且 `attempts < 3`：改為 `queued`。
- `sent`、`attempts = 3` 的 `failed`、仍在寄送中的 `queued`：不動。

接著依收件人建立「寄送中」的信，`message_id` 回填到本次 `queued` 的通知，`found` 為本次排入件數，`noEmail` 為目前沒有地址的等待件數。

**Finish 的流程：** 只處理 `run_id = p_run AND status = 'sending'` 的信。成功時信改為 `sent`、記 `sent_at`、`subject` 與 `provider_id`，通知改為 `sent`；失敗時信改為 `failed`、記 `error`，通知 `attempts + 1`、改為 `failed`。最後寫入檢查的 `finished_at` 與各項計數。重複呼叫不改變結果。

- [ ] **Step 1: 寫測試 `database/tests/test_email_notifications.py`**

  沿用 `test_punch_corrections.Org`、`test_shift_swaps.open_confirmed`、`test_leave_requests` 與 `test_roster_aggregation` 的輔助函式建立合成單位、案件與班表；以 `UPDATE hr.employee SET email` 設定信箱。`wjcch_db_test` 可能有其他已提交的資料，斷言一律只看本測試的人員。測試如下：
  - `test_manager_steps_are_due_once_nothing_waits_before`：員工送補打卡，組長的 `case:<id>:1` 到期、課長沒有；組長核准後換成課長的 `case:<id>:2`。
  - `test_confirmers_are_due_before_managers`：有代班人的請假，代班人 `leave_confirm` 到期、組長沒有；代班人同意後組長的 `leave` 到期。調班對象為 `swap_confirm`。
  - `test_substitute_item_hides_the_leave_type`：`leave_confirm` 的 `details` 只有 `shifts`，沒有 `type`。
  - `test_roster_cases_and_ready_units_are_due`：個人班表送出後，可送出的主管有一筆 `roster_send`（每位送出者一筆，`details.member` 為姓名）；主管送出後換成上層的 `roster_approve`。
  - `test_inactive_or_blocked_steps_are_not_due`：主管指派結束後的關卡與有 `block_reason` 的案件都不出現。
  - `test_dispatch_sends_each_item_once`：begin 回傳一封信、finish 成功後再 begin 沒有信；通知為 `sent`，信有 `sent_at`、`subject`。
  - `test_items_merge_into_one_message_per_recipient`：同一位主管有兩件，begin 只給一封信、兩個事項。
  - `test_missing_email_waits_and_sends_once_added`：沒有信箱時為 `no_email`、`noEmail` 為 1、不建立信；補上信箱後下一次 begin 寄出。
  - `test_failures_retry_up_to_three_times`：連續三次 finish 失敗後第四次 begin 不再領取，`attempts = 3`。
  - `test_handled_items_are_not_sent`：已核准的案件不到期；一次失敗後案件被核准，下一次 begin 不再領取。
  - `test_gmail_failure_claims_nothing`：`p_failure = 'Gmail 帳號驗證失敗'` 時，檢查已結束且記下原因，沒有新的通知與信；之後不帶 failure 的 begin 正常領取。
  - `test_stale_sending_counts_as_a_failure`：把一封信的 `created_at` 改成 31 分鐘前，下一次 begin 把它記為失敗（`attempts = 1`）並重新領取。
  - `test_concurrent_runs_claim_once`：兩條連線以 `Barrier` 同時 begin，只有一邊拿到該人的信（參考 `test_shift_swaps` 的並行寫法，需提交合成資料並在結束時清除）。
  - `test_manual_run_requires_system_admin`：一般員工登入回 403、無效登入回 401；系統管理者登入建立 `trigger = 'manual'`、`triggered_by` 為本人的檢查。
  - `test_new_tables_require_server_entry_points`：`hr_web_pilot` 不能 SELECT 三張新表、不能呼叫 `email_due_items`，可以 EXECUTE begin／finish。

- [ ] **Step 2: 執行測試確認失敗**

  Run（專案根目錄 PowerShell）：
  `docker run --pull never --rm --user 0:0 --network wjcch_default --mount "type=bind,source=$PWD,target=/workspace" --mount "type=bind,source=$PWD\collector\src,target=/app/src,readonly" --env HR_INTEGRATION=1 -w /workspace/collector wjcch-collector-test:hr-modes python -B -m pytest -q -p no:cacheprovider /workspace/database/tests/test_email_notifications.py`
  Expected：全部 FAIL（函式不存在）。

- [ ] **Step 3: 寫 migration `20261218120000_add_email_notifications.sql`**：依上方 Interfaces、事件判定、Begin 與 Finish 流程，以及權限規則撰寫。檔頭註解說明用途、不修改任何既有物件。

- [ ] **Step 4: 套用到 `wjcch_db_test` 並跑測試**

  Run：`Get-Content -Raw -Encoding UTF8 database/migrations/20261218120000_add_email_notifications.sql | docker exec -i wjcch psql -X -w -U db_owner -d wjcch_db_test -v ON_ERROR_STOP=1 -1`，再執行 Step 2 的指令。
  Expected：`test_email_notifications.py` 全部 PASS；再跑 `.\scripts\hr-db.ps1 verify` 的同一組測試（Step 2 指令把路徑換成 `/workspace/database/tests`），全部 PASS。

- [ ] **Step 5: 回復腳本 `database/tools/rollback-email-notifications.sql`**：依序刪除 `email_dispatch_finish`、`email_dispatch_begin`、`email_due_items`、`email_notification`、`email_message`、`email_run`，並刪除 `db_migrations.hr` 的該版本。在測試庫跑一次回復，確認物件消失、其他測試照常通過，再重新套用 migration。

- [ ] **Step 6: Commit**：`git add database/migrations/20261218120000_add_email_notifications.sql database/tools/rollback-email-notifications.sql database/tests/test_email_notifications.py`；訊息 `Find the approvals and confirmations waiting on someone and record each email sent`。

### Task 2: 組信

**Files:**
- Create: `web/lib/email-notifications.ts`
- Create: `web/lib/email-notifications.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `item` 形狀；`leaveTypeLabels`、`formatLeaveHours`（`web/lib/leave-request.ts`），`profileSectionLabels`（`web/lib/profile-change.ts`），`rosterDateLabel`（`web/lib/roster-calendar.ts`），`taipeiClock`（`web/lib/punch-correction.ts`）。
- Produces:
  - `type EmailItemKind = "punch_correction" | "leave" | "shift_swap" | "profile_change" | "roster_approve" | "roster_send" | "leave_confirm" | "swap_confirm"`
  - `type EmailItem = { key: string; kind: EmailItemKind; caseId: string | null; path: string; applicant: string | null; unit: string; submittedAt: string | null; details: Record<string, unknown> }`
  - `type EmailBatch = { messageId: string; to: string; name: string; items: EmailItem[] }`
  - `type ComposedEmail = { subject: string; html: string; text: string }`
  - `composeEmail(batch: EmailBatch, origin: string, now: Date): ComposedEmail`
  - `failureReason(error: unknown): string`（最多 500 字，不含任何環境變數值）
  - `qrContentId = "home-qr"`（HTML 以 `<img src="cid:home-qr">` 引用）

**文案（照抄）：**
- 單件主旨：`【人資工作台】<標籤>：<對象>`。標籤依序為：
  - `punch_correction`：補打卡申請待您簽核
  - `leave`：請假申請待您簽核
  - `shift_swap`：調班申請待您簽核
  - `profile_change`：個人資料申請待您審核
  - `roster_approve`：班表待您簽核
  - `roster_send`：班表待您送出
  - `leave_confirm`：代班待您確認
  - `swap_confirm`：調班待您確認

  對象為申請人姓名；兩種班表為「單位 YYYY 年 M 月」。
- 多件主旨：`【人資工作台】有 N 件事項待您處理`。N 為合併後的卡片數。
- 開頭：`<姓名> 您好：`、`以下事項等待您處理（台北時間 YYYY/MM/DD HH:mm）`。
- 分組依序為：
  - 「待您簽核」：補打卡、請假、調班、個人資料、班表待簽核。
  - 「待您確認」：代班確認、調班確認。
  - 「待您送出班表」：班表待送出。
- 卡片按鈕：「開啟這件」。
- 頁尾：「人資工作台首頁」連結、QR Code 說明「用手機掃描開啟人資工作台」、「此信由系統自動寄出，請勿直接回覆。」、「電子郵件有誤請至「我的資料」修改。」。
- 失敗原因：
  - `EAUTH`：「Gmail 帳號驗證失敗，請檢查 GMAIL_USER 與 GMAIL_APP_PASSWORD」
  - `EENVELOPE`、回應碼 550／553 且與收件人有關：「收件地址無效」
  - 回應含 `5.4.5` 或 `Daily user sending limit`：「已達 Gmail 每日寄信上限」
  - `ETIMEDOUT`、`ECONNECTION`、`ESOCKET`：「無法連線到 Gmail」
  - 缺少變數：「尚未設定 GMAIL_USER 或 GMAIL_APP_PASSWORD」
  - 其他：「寄送失敗」

  以上原因之後都以括號附上 `code`／`responseCode`。

- [ ] **Step 1: 寫測試 `web/lib/email-notifications.test.ts`**（node:test）：
  - `uses the item label for a single item`：一件請假的主旨為 `【人資工作台】請假申請待您簽核：王小明`；一件 roster_send 為 `【人資工作台】班表待您送出：資訊組 2027 年 1 月`。
  - `counts cards after merging roster submissions`：同單位同月三筆 roster_send ＋ 一件補打卡 → 主旨 `【人資工作台】有 2 件事項待您處理`，HTML 中三位姓名在同一張卡。
  - `orders the sections`：「待您簽核」在「待您確認」之前，「待您送出班表」最後；沒有事項的分組不出現。
  - `writes each kind's key facts`：請假含假別標籤、`12/20（五）08:00–12:00`、`4 小時`、代班人；調班含 `12/20（五）王小明 ↔ 12/22（日）李小華`；個人資料含「聯絡方式」；補打卡含補上班時間。
  - `hides the leave type from a substitute`：`leave_confirm` 的 HTML 與純文字都不含任何 `leaveTypeLabels` 的值，含班別與時段。
  - `links to the case and the home page`：卡片連結為 `${origin}${path}`，頁尾為 `${origin}/`，純文字版也列出兩者，HTML 含 `cid:home-qr`。
  - `escapes names in the HTML`：申請人 `<b>&王</b>` 在 HTML 為 `&lt;b&gt;&amp;王&lt;/b&gt;`，純文字版原樣。
  - `explains failures in Chinese`：上述每種錯誤都對應正確原因，並附代碼；傳入含密碼字串的錯誤訊息時，結果只含原因與代碼。
- [ ] **Step 2:** `npm.cmd test`（於 `web/`）→ 新測試 FAIL（模組不存在）。
- [ ] **Step 3: 實作 `web/lib/email-notifications.ts`**：
  - HTML 用表格版面、內嵌 CSS、寬度 600 px 內，色票為 `#2b598b`、`#386da7`、`#eaf3ff`。
  - 所有動態文字經 `escapeHtml`；按鈕用 `<a>`。
  - 不 import `server-only` 或 React，保持可測試。
- [ ] **Step 4:** `npm.cmd test` → 全部 PASS；`npm.cmd run typecheck` 通過。
- [ ] **Step 5: Commit**：訊息 `Compose one notification email per person with links and the home page QR code`。

### Task 3: 寄送、排程與上線前驗證

**Files:**
- Create: `web/lib/email-sender.ts`、`web/lib/email-dispatch.ts`、`web/lib/email-dispatch.test.ts`、`web/lib/email-dispatch-db.ts`
- Create: `web/app/api/cron/email-notifications/route.ts`、`web/vercel.json`
- Modify: `web/package.json`、`web/package-lock.json`（`nodemailer`、`qrcode` 與型別，固定版本、不加 `^`）、`web/README.md`、`docs/development-requirements.md`（§3.8 加入 Email 通知規則）

**Interfaces:**
- Consumes: Task 1 的 begin／finish；Task 2 的 `composeEmail`、`failureReason`、`EmailBatch`、`ComposedEmail`、`qrContentId`。
- Produces:
  - `type Mailer = { verify(): Promise<void>; send(to: string, email: ComposedEmail): Promise<string | null> }`（回傳 Gmail 的 messageId）
  - `gmailMailer(origin: string): Mailer`：`smtp.gmail.com:465`、`secure: true`、`pool: true`，附 QR Code PNG（`qrcode.toBuffer(origin + "/", { type: "png", width: 320, margin: 2 })`，`cid: qrContentId`），寄件人 `WJCCH 人資工作台 <GMAIL_USER>`。
  - `outboxMailer(directory: string, origin: string): Mailer`：寫 `<時間>-<messageId>.html`，QR Code 以 data URI 取代 `cid:`。
  - `type DispatchBegin = { runId: string; found: number; noEmail: number; failure: string | null; messages: EmailBatch[] } | { status: number; error: string }`
  - `type DispatchResult = { messageId: string; ok: true; subject: string; providerId: string | null } | { messageId: string; ok: false; subject: string; error: string }`
  - `type DispatchSummary = { runId: string; found: number; sent: number; failed: number; noEmail: number; failure: string | null }`
  - `type DispatchStore = { begin(failure: string | null): Promise<DispatchBegin>; finish(runId: string, results: DispatchResult[]): Promise<DispatchSummary | { status: number; error: string }> }`
  - `runEmailDispatch(store: DispatchStore, mailer: Mailer, origin: string, now: () => Date, budgetMs?: number): Promise<DispatchSummary | { status: number; error: string }>`：超過 `budgetMs`（排程網址為 45 秒）後，其餘信件記為失敗「本次檢查時間不足，下次檢查再寄」，避免函式逾時留下已領取卻未回報的信。
  - `dispatchStore(mode: "cloud-pilot" | "local", login: Buffer | null): DispatchStore`：cloud-pilot 用新增的 `queryCloudPilotLong`（單一交易內以 `set_config('statement_timeout', '30s', true)` 放寬連線池的 5 秒上限，正式庫 begin 實測約 0.6 秒）；local 用 `rosterPool("local")`，在 `BEGIN READ WRITE` … `COMMIT` 內呼叫。第 2 步的立即檢查會傳入登入 hash。

- [ ] **Step 1: 寫測試 `web/lib/email-dispatch.test.ts`**（假的 store 與 mailer）：
  - `stops before begin when Gmail refuses the login`：`verify` 丟 `EAUTH` → `begin` 只以 failure 呼叫一次，沒有寄信、沒有 finish，回傳的 `failure` 為 Gmail 驗證失敗的中文原因。
  - `sends each message and reports the results`：兩封信都寄出，finish 收到兩筆 `ok: true`，含主旨與 providerId。
  - `records one failure and keeps sending`：第一封丟 `EENVELOPE`，第二封照寄，finish 收到 `ok: false`（原因「收件地址無效」）與 `ok: true`。
  - `finishes the run when there is nothing to send`：begin 回傳空 `messages` 時仍呼叫 finish（寫入結束時間與計數），不呼叫 `send`。
  - `passes a begin error through`：begin 回 `{status: 403}` 時原樣回傳。
- [ ] **Step 2:** `npm.cmd test` → 新測試 FAIL。
- [ ] **Step 3: 安裝套件**：`npm.cmd install --save-exact nodemailer qrcode` 與 `npm.cmd install --save-exact --save-dev @types/nodemailer @types/qrcode`。若 nodemailer 已自帶型別就不裝 `@types/nodemailer`。
- [ ] **Step 4: 實作 `email-dispatch.ts`、`email-sender.ts`、`email-dispatch-db.ts`**：
  - 寄送逐封依序進行。每封的例外以 `failureReason` 轉成中文，不中斷其他封。
  - 程式中不得 `console.log` 信件內容或環境變數。
- [ ] **Step 5: 排程網址 `web/app/api/cron/email-notifications/route.ts`**：
  - 匯出 `GET`、`dynamic = "force-dynamic"`、`maxDuration = 60`。
  - 判斷執行環境：
    - `VERCEL === "1"`、`VERCEL_ENV === "production"` 且資料庫變數齊全：用 cloud-pilot 與 `gmailMailer`。
    - 非 Vercel、`HR_LINE_TEST === "1"` 且 host 為 loopback：用 local。有 Gmail 變數就用 `gmailMailer`，否則用 `outboxMailer("../.local/email-outbox")`。
    - 其他情況：回 404。
  - `CRON_SECRET` 未設定，或 `Authorization` 與 `Bearer <CRON_SECRET>` 不符（以 `timingSafeEqual` 比對）：回 401。
  - 回應 `Cache-Control: no-store`，內容為 `DispatchSummary`，或 `{error}` 加對應狀態碼。
- [ ] **Step 6: `web/vercel.json`**：

  ```json
  {
    "$schema": "https://openapi.vercel.sh/vercel.json",
    "schedules": {
      "email-notifications": {
        "schedule": "0 * * * *",
        "timezone": "Asia/Taipei",
        "path": "/api/cron/email-notifications",
        "requestMethod": "GET"
      }
    }
  }
  ```

- [ ] **Step 7: 文件**：
  - `web/README.md` 新增「Email 通知」一節：三個變數名稱與用途，以及本機 `.local/email-outbox/` 預覽方式。
  - `docs/development-requirements.md` §3.8 補上：每小時檢查、通知對象、只通知一次、沒信箱不寄、重試 3 次、信件內容不含敏感資料。
- [ ] **Step 8: 本機驗證**：
  1. `npm.cmd test`、`npm.cmd run typecheck`、`npm.cmd run build` 都通過。
  2. 以 `HR_LINE_TEST=1`、暫設的本機 `CRON_SECRET` 啟動 dev server。
  3. 在 `wjcch_db_test` 提交一組合成的等待案件（含有、無信箱各一人）。
  4. 呼叫 `/api/cron/email-notifications`：確認 401（無密鑰），以及帶密鑰時的回應計數。
  5. 用瀏覽器開啟 outbox 的 HTML，以 320 px 與 600 px 截圖核對版面、連結與 QR Code，並解碼 QR Code 確認內容是首頁網址。
  6. 清除合成資料。
  7. 查 Modern Web Guidance 是否有 HTML Email 或圖片替代文字的指引，記錄結果。
- [ ] **Step 9: Commit**：訊息 `Send the waiting approvals by Gmail every hour`。

### Task 4: 正式環境上線與驗收交付

**Files:** 無新增（只套用 Task 1 的 migration、推送 `main`）

- [ ] **Step 1: 正式庫套用**：
  1. `apply_migration` 套用 Task 1 的 migration，名稱為 `20261218120000_add_email_notifications`，結尾寫入 journal 與 sha256。
  2. 比對三個新函式的 `md5(pg_get_functiondef)` 與本機相同。
  3. 確認三張表的 RLS 已開啟，且權限只有 begin／finish 授權給 `hr_web_pilot`。
  4. 以 `BEGIN READ ONLY; SET LOCAL ROLE hr;` 執行 `SELECT kind, count(*) FROM hr.email_due_items() GROUP BY kind`，核對結果與目前 6 件進行中的案件一致。
- [ ] **Step 2: 推送**：`git push origin main`。以 Vercel MCP 確認 production 部署為 READY，且部署設定含 `email-notifications` 排程；若排程未出現，查部署事件中的錯誤再處理。
- [ ] **Step 3: 第一次執行**：
  1. 等下一個整點後 15 分鐘，或請使用者在 Vercel 專案的 Schedules 按「Run」。
  2. 以唯讀查詢 `hr.email_run`、`hr.email_message`、`hr.email_notification`，回報找到件數、寄出、失敗與未留信箱。
  3. 以 `get_runtime_logs` 確認沒有錯誤。
- [ ] **Step 4: 交付驗收**：資訊組只有 P271 一人，無法被指定為代班人（代班人須同單位），改以跨單位調班驗收（調班不限同單位）：
  1. 以身分切換成其他單位、與 P271 同一天都有班的同仁，送出一件與 P271 同一天互換的調班。
  2. 下一次檢查後，P271 應收到「調班待您確認」，確認內容、連結與 QR Code。
  3. 切回本人，在「請假/調班」的「待我確認」按「不同意」並填原因，案件不會送到主管，班表也不變。案件仍會留在該同仁的申請紀錄，事先與對方說明。
  4. 其他七種信件以本機 `.local/email-outbox/` 的預覽核對版面。

  附上實際套用的環境、資料庫異動與結果。

## 第二步：發信紀錄

使用者確認的做法：系統管理者在首頁「管理服務」開啟「發信紀錄」，觀察寄送結果並可「立即檢查」。依實際登入判斷，身分切換不影響。

### Task 5: 讀取發信紀錄的資料庫函式

**Files:**
- Create: `database/migrations/20261218150000_add_email_log.sql`
- Create: `database/tools/rollback-email-log.sql`
- Modify: `database/tools/rollback-email-notifications.sql`（註明先執行 rollback-email-log.sql）
- Test: `database/tests/test_email_log.py`

**Interfaces:**
- Produces: `hr.admin_email_log(p_login bytea, p_filter jsonb) RETURNS jsonb`，`p_filter` 為 `{part: all|messages, status: all|sent|failed, before: 數字字串|null}`。`part='all'` 回傳 `checkedAt`、`today{sent,failed}`、`runs`（最近 24 次）、`messages`、`nextCursor`、`missing`；`part='messages'` 只回傳 `messages` 與 `nextCursor`。未登入 401、非系統管理者 403、篩選錯誤 400。
- Consumes: Task 1 的 `hr.email_run`、`hr.email_message`、`hr.email_notification`、`hr.email_due_items()`；立即檢查沿用 `hr.email_dispatch_begin`。

- [x] **Step 1: 測試**：權限與篩選檢查、兩種 part 的鍵、檢查紀錄與信件與事項、24 次上限、每頁 50 封與游標、重試後的事項歸屬、未留信箱的人、函式屬性與權限（只授權 `hr_web_pilot`）。
- [x] **Step 2: 實作並套用本機** `wjcch_db_test`，`test_email_log.py` 與全套資料庫測試通過。

### Task 6: 發信紀錄頁面

**Files:**
- Create: `web/lib/email-log.ts`、`web/lib/email-log.test.ts`、`web/lib/email-log-db.ts`
- Create: `web/app/api/admin/email-log/route.ts`（POST：`log`、`messages`、`check`）
- Create: `web/app/admin/email-log/page.tsx`、`web/components/email-log.tsx`、`web/components/email-log.module.css`、`web/components/email-log-art.tsx`
- Modify: `web/lib/email-sender.ts`（共用 `dispatchMailer`）、`web/app/api/cron/email-notifications/route.ts`、`web/lib/email-notifications.ts`（匯出 `emailCards`、`emailCardLabels`）、`web/lib/features.ts`、`web/components/portal.tsx`、`web/components/feature-icons.ts`、`web/app/employees/page.tsx`（`from=email-log` 返回）

- [x] **Step 1: 單元測試**：請求解析、台北時間、檢查方式與結果文字、重試文字。
- [x] **Step 2: 介面**：摘要卡（今日寄出大字、失敗與未留信箱、最近一次檢查、信封插圖）、立即檢查與結果對話框、檢查紀錄（預設收合）、發信清單（全部／已寄出／失敗、載入更多、展開信中事項）、未留電子郵件。按鈕依 §2.5，動效以 GSAP 並支援減少動態。
- [x] **Step 3: 驗證**：`npm.cmd test`、`typecheck`、`build`；本機以合成資料在 320 px、200% 文字與鍵盤操作核對，立即檢查寫入本機 outbox；清除合成資料。

### Task 7: 正式環境上線

- [ ] **Step 1**：`apply_migration` 套用 `20261218150000_add_email_log` 並寫入 journal；比對 `md5(pg_get_functiondef)` 與本機相同，確認 EXECUTE 只授權 `hr_web_pilot`。
- [ ] **Step 2**：推送 `main`，確認 Vercel production 為 READY。
- [ ] **Step 3: 交付驗收**：P271 開啟「管理服務 → 發信紀錄」，查看今日的檢查紀錄，按一次「立即檢查」（會真的寄出尚未通知的事項）。
