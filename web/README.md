# 人資工作台本機原型

由專案根目錄啟動。使用 Node.js 20.9 以上版本。

```powershell
cd web
npm ci
npm run dev
```

若 Windows PowerShell 限制執行 `npm.ps1`，請使用 `npm.cmd`。

## LIFF 串接隔離測試庫

套用 LINE 綁定與系統管理者授權 migration 後，可在專案根目錄使用 PowerShell 7 啟用本機串接。設定指令只對 `wjcch_db_test` 安裝測試函式與兩筆合成員工，並準備僅能執行測試函式的 Web 角色。PostgreSQL 容器需將連接埠提供至 `127.0.0.1:5432`。

```powershell
.\scripts\hr-line-web-test.ps1
$env:HR_LINE_TEST = '1'
Set-Location web
npm.cmd run dev
```

- [首次綁定](http://127.0.0.1:3100/liff) 使用 `Z000000001` 和 `1992-06-15`；[留職停薪情境](http://127.0.0.1:3100/liff?demo=leave) 使用 `Z000000005` 和 `1990-10-25`。畫面亦會提示合成資料。
- [從打卡紀錄進入](http://127.0.0.1:3100/liff?returnTo=%2Fattendance) 可驗證確認綁定後回到原功能。合成員工沒有打卡帳號與已生效班表，頁面會提示尚未設定打卡帳號。
- 登出會撤銷目前登入，下一次以相同模擬 LINE 身分開啟 `/liff` 會直接進入工作台。綁定與比對次數保存在 PostgreSQL，重啟網頁伺服器仍保留。
- 本機驗收使用合成 LINE 憑證，`HR_LINE_TEST` 僅在非 Vercel 的 loopback 網址生效。移除該環境變數後重啟，即回到原型／HTTPS 憑證驗證模式。

## 驗收

- [桌機入口](http://127.0.0.1:3100/) 提供 LINE 模擬入口，並可展開「預覽已綁定的角色」。
- [首次 LIFF 進入](http://127.0.0.1:3100/?entry=line) 會直接開啟員工身分驗證。使用證件號碼 `TEST000001` 和西元生日 `1992-06-15` 進行測試。資料比對通過後，畫面會列出員工帳號 `DEMO-1001` 供確認。確認綁定後顯示個人服務選單。
- [留職停薪員工](http://127.0.0.1:3100/?entry=line&demo=leave) 可照常綁定與登入。使用合成證件號碼 `TEST000005` 和生日 `1990-10-25`。
- 首次綁定自確認 LINE 身分起限時 15 分鐘。每個 LINE 身分在該時段內最多比對失敗 5 次，重新整理、取消後再開啟和換瀏覽器都共用次數與原期限。達上限後，等該時段結束即可重新驗證。
- [已綁定的部級主管](http://127.0.0.1:3100/?entry=line&demo=department) 直接進入功能選單，可查看授權範圍。[院級主管](http://127.0.0.1:3100/?entry=line&demo=executive)與[系統管理者](http://127.0.0.1:3100/?entry=line&demo=admin)也可用同樣方式驗收。
- 登出後從同一個 LINE 測試身分進入，可略過比對。重啟本機 Node.js 程序可清空本次測試的綁定並重做首次驗證。手機畫面可在瀏覽器裝置模擬模式檢視。

原型僅接受合成資料。員工帳號使用對應的 `employee_no`，綁定與授權使用員工內部 ID。功能頁為入口預覽，由後端檢查角色。

## 共用讀取提示與動效

頁面載入使用 App Router 的共用 `loading.tsx`，站內導覽使用 `PortalLink`。新增需要等待的操作時，可在操作期間以 `LoadingFeedback` 傳入狀態文字。重疊的等待共用一個齒輪提示，快速完成時會略過提示。使用者啟用減少動態效果時，齒輪保持靜止，頁面與步驟直接切換。

## 使用 ngrok 驗收本機 LIFF

在專案根目錄的 PowerShell 執行以下指令。把網域與 LINE 識別碼填成開發頻道的設定。隧道模式使用 `wjcch_db_test` 的獨立 Web 角色，綁定與已驗證的登入保存在本機測試庫。

```powershell
.\scripts\hr-line-web-test.ps1 -Tunnel
$env:HR_LINE_TUNNEL_ORIGIN = 'https://pleasantly-flying-falcon.ngrok-free.app'
$env:LINE_LIFF_ID = '2012756681-yI3hpTek'
$env:LINE_LOGIN_CHANNEL_ID = '2012756681'
Set-Location web
npm.cmd run build
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3101
```

在另一個 PowerShell 開啟 HTTPS 隧道。

```powershell
ngrok http http://127.0.0.1:3101 --url https://pleasantly-flying-falcon.ngrok-free.app --inspect=false
```

[開發用 LIFF](https://liff.line.me/2012756681-yI3hpTek) 的 Endpoint 指向 [本機 HTTPS 入口](https://pleasantly-flying-falcon.ngrok-free.app/liff)。在合成資料模式中，首次驗收使用 `Z000000011`、`1992-06-15`，預期顯示 `LTEST2001`。留職停薪驗收用 `Z000000015`、`1990-10-25`，預期顯示 `LTEST2005`。兩個程序須運行才能從手機開啟。

### 手動停止 ngrok 隧道

如果 ngrok 是在 PowerShell 視窗中啟動的，回到該視窗按 `Ctrl+C`。如果 ngrok 是由專案在背景啟動，請在專案根目錄執行下列指令。指令會讀取啟動時記錄的 PID，確認程序名稱和轉發目標後才停止。

```powershell
$agentPidFile = '.local/verification/ngrok-liff-agent.pid'
if (-not (Test-Path -LiteralPath $agentPidFile)) {
    throw '找不到背景 ngrok 的 PID 記錄。'
}

$ngrokProcessId = [int](Get-Content -LiteralPath $agentPidFile -Raw)
$tunnel = Get-CimInstance Win32_Process -Filter "ProcessId=$ngrokProcessId" -ErrorAction Stop
if ($tunnel.Name -eq 'ngrok.exe' -and $tunnel.CommandLine -match '127\.0\.0\.1:3101(?=\s|"|$)') {
    Stop-Process -Id $ngrokProcessId
} else {
    Write-Host '找不到原本轉發到 3101 的 ngrok 程序。'
}
```

停止後，外部 LIFF 入口會暫時無法連線。要恢復入口，可重新執行上方的 ngrok 啟動指令。

### 以 P271 驗收正式員工綁定

在上述本機 Web 的建置與啟動指令前設定 `HR_LINE_PILOT=1`。此模式透過 `hr` 連線到本機 `wjcch_db`，只接受獲准的 LINE 帳號，且只和 `P271` 的員工主檔比對。伺服器從忽略版本控制的 `.local/database/secrets/` 讀取 `hr_local_password` 和 `hr_line_pilot_subject`。ngrok 使用 `--inspect=false`。

1. 以獲准的 LINE 帳號開啟開發用 LIFF，由本人在頁面輸入證件號碼及西元出生日期，核對員編、姓名和單位後確認綁定。
2. 在手機登出，再從桌機的本機 HTTPS 入口使用同一個 LINE 帳號登入。兩端應顯示相同員編，登入時會略過首次比對。
3. 結束驗收後，可停止 3101 服務。若要回到合成資料模式，先移除 `HR_LINE_PILOT`，再啟動原先的隧道版本。

## Vercel 全院試用

Vercel 專案 `web` 以 `web/` 為建置目錄。[LIFF 入口](https://web-three-coral-4cwibhtp88.vercel.app/liff) 與 [班表入口](https://web-three-coral-4cwibhtp88.vercel.app/roster) 共用 LINE 驗證。在首頁或功能頁按「使用 LINE 驗證」會直接開啟 LINE 授權，取消授權或返回上一頁時改顯示手動按鈕。首次登入以證件號碼和出生日期比對正式人事資料，確認後建立 LINE 綁定。比對不到時，畫面提醒員工主檔可能未登記證件號碼或出生日期，請員工洽資訊單位補登。為避免透露證件號碼是否屬於本院員工，畫面不區分哪一項有誤。只有證件號碼已登記、出生日期空白時，才明確指出缺少出生日期。這兩種情況都計入 5 次比對上限。在職與留職停薪員工可登入。主管權限依當下有效的主管指派判定，系統管理權限依既有授權判定。

驗收不同員工或主管的班表權限時，以 P271 的 LINE 帳號登入，在首頁管理服務開啟「身分切換」，以姓名、員編或單位找出在職的驗收對象，再按「切換驗收身分」。對象可以尚未綁定 LINE。頁首會顯示本次驗收身分，按「切回本人」即可結束。切換的編輯、送出、彙整及簽核均以正式名冊的權限執行，並寫入正式庫，案件歷程會標明實際操作的管理者。管理者授權本身的測試仍可依 [P271 角色切換](../database/README.md#p271-角色切換) 操作。

Vercel 專案的 Production 環境設定 `HR_LINE_PILOT_HOST`、`LINE_LIFF_ID` 和 `LINE_LOGIN_CHANNEL_ID`，並將 `HR_LINE_PILOT_DATABASE_URL` 和 `HR_LINE_PILOT_DATABASE_CA` 設為伺服器端設定。資料庫 URL 使用正式 Supabase 的交易連線池以及專用角色 `hr_web_pilot`，憑證驗證保持啟用。網頁與 LINE 都使用相同域名和短效登入 Cookie。Preview 部署與其他主機名稱不會啟用正式名冊。

電腦瀏覽器改走 LINE 網頁登入：`/api/line/login` 轉到 LINE，LINE 驗證後回到 `/api/line/callback`。Production 另需設定敏感環境變數 `LINE_LOGIN_CHANNEL_SECRET`（LINE Developers 該頻道的 Channel secret），並在同一頻道 LINE Login 分頁的 Callback URL 登錄 `https://<正式網域>/api/line/callback`。缺少 Channel secret 時，電腦登入頁會顯示「電腦登入尚未完成設定」。更換 Channel secret 或網域時，兩邊要一起更新並重新部署。手機與 LINE 內開啟仍使用 LIFF。

閒置登出由資料庫的 `hr.line_login_identity` 判斷。`signedInHash`（`web/lib/line-test-db.ts`）在每個請求第一次查詢登入時更新聯繫時間，帶 `X-HR-Background: 1` 的請求除外。`SessionWatch`（`web/components/session-watch.tsx`）負責提醒、清畫面與分頁同步，以 `GET /api/session` 查詢剩餘時間，以 `POST /api/session` 繼續使用。

先在隔離庫驗證並套用 `open_line_employee_enrollment` migration，再部署 Vercel 網頁。Vercel 專用角色 `hr_web_pilot` 僅可執行獲授權的函式。若需回復單人驗收，回復上一版 Vercel 部署和原本的 `HR_LINE_PILOT_SUBJECT_SHA256` 設定，並從維護備份還原登入與名冊函式。若 LINE Login 頻道已發布，應從應用程式控制存取。

「身分切換」需先套用 `add_admin_identity_switch` migration，再更新網頁部署。每次操作以原 LINE 登入工作階段、管理者授權和驗收對象核對權限。正式案件或班表版本可從 `hr.admin_identity_switch_action` 依月份、單位及案件編號追查。回復時先停用新版入口並結束作用中的切換，保留稽核資料供核對。

Vercel Production 設定 `HR_ROSTER_CLOUD_DRAFTS=1` 後可從班表頁儲存草稿。要回復名冊唯讀，移除該設定並重新部署，或切回先前的唯讀部署，再撤銷 `hr_web_pilot` 對 `hr.roster_web_pilot_draft_read`、`hr.roster_web_pilot_draft_save` 的執行權。已儲存的草稿保留於正式庫。

班表沒有送出期限，原本的 `HR_ROSTER_SUBMISSION_DAY` 設定已不再讀取。下個月班表尚未送出時，首頁標籤與待處理事項從每月 19 日起提醒。

「主管簽核」原名「班表簽核」，網址由 `/roster/approvals` 改為 `/approvals`，`next.config.ts` 以永久轉址保留舊網址與查詢參數，`featureForPath` 也接受舊路徑，讓 LINE 登入返回舊網址時仍回到此頁。

首次部署班表簽核時，先驗證和套用 `add_roster_approvals` migration，再更新 Vercel 既有草稿函式，以及 `database/tools/roster-web-pilot-approval.sql` 的簽核入口。共用路徑預覽與動態院級動作使用後續的 `rework_roster_approval_routes` migration。

個人班表送出及逐級彙整使用 `add_roster_member_submissions` 與 `aggregate_roster_approval` migration。「班表編輯」頁顯示個人簽核進度，主管簽核頁依月份顯示人員及下層單位的收件進度。最後一位院級以下主管在彙整送出時選擇院級簽核或知會。部署前在 `wjcch_db_test.hr` 驗證後端權限、彙整及生效，再依確認更新 Supabase `wjcch.hr` 與 Vercel。若需回復，先暫停新版送出，保留已送快照、鎖定及處理紀錄，再切至能讀取既有資料的相容版本。

主管簽核的班表待處理件數使用 `count_roster_waiting_across_months` migration：`hr.roster_review_waiting` 以單月畫面的同一套判定列出每個月份可送出的單位與待本人簽核的單位班表案件（知會不算），`hr.roster_review_list` 多回傳 `waitingMonths`。首頁「主管簽核」標籤合計所有月份的件數。部署時先套用 migration 再推送網頁，舊網頁不讀新欄位。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-roster-review-waiting.sql`。

「班表」分頁的跨月份清單使用 `list_roster_approvals_across_months` migration：`hr.roster_review_inbox` 回傳待我處理（可送出的單位與待本人簽核的案件，件數與 `hr.roster_review_waiting` 一致）、最近 30 天的知會與本人最近 30 天送出、核准或退回的案件，簽核入口與身分切換以唯讀動作 `reviewInbox` 讀取；本人退回的案件也可再開啟。清單點選後以 `?month=&unit=` 開啟單位明細、以 `?case=` 開啟案件，與通知信連結相同，只帶月份的舊連結開啟清單。部署時先套用 migration 再推送網頁，舊網頁不呼叫新動作。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-roster-review-inbox.sql`。

單位與案件明細的月表使用 `show_unit_sheet_in_roster_review` migration。`components/roster-review-sheet.tsx` 以唯讀方式沿用「全單位排班」的 `SheetGrid`、小卡與匯出 Excel；`lib/roster-review.ts` 把 `hr.roster_review_month` 的結果轉成月表的人員、班表與比對基準，統計與每日人數沿用 `lib/unit-sheet.ts`。休假天數與假日由伺服器端 `readSheetCalendar` 讀取全院行事曆，和 `/api/roster/sheet` 共用。部署時先套用 migration 再推送網頁，舊網頁不讀新欄位。

「班別設定」與單位班別選單使用 `add_unit_shift_types` migration。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 備份班別相關的五張表、套用 migration 並寫入 journal，接著以 `node -e "process.stdout.write(require('./database/tools/render-line-web-pilot.cjs').rosterWebPilotDraftFunctions())"` 產生的 SQL 更新 `hr.roster_web_pilot_shift_options`。舊網頁在這段期間仍可讀取選單。推送 `main` 並確認 Vercel 部署完成後，才匯入初始單位班別，避免舊網頁遇到 `P:6-10` 這類代號。匯入、撤回與回復的 SQL 見 [資料庫說明](../database/README.md#班別時段版本)。若需回復網頁，切回先前的部署即可，相容版 `hr.roster_shift_options()` 仍保留。

「班表編輯」的單位行事曆使用 `add_roster_unit_view` migration：每筆班次標示是否已生效，一般使用者一律唯讀查看所屬單位的全部人員，本人排第一並以紅色標示。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，接著以同一個產生指令更新雲端函式，新增的 `hr.roster_web_pilot_unit_view` 會一併授權給 `hr_web_pilot`。回復時以 `psql -1` 執行 `database/tools/rollback-roster-unit-view.sql`，再切回先前的網頁部署。

「LINE 綁定管理」使用 `add_line_binding_admin` migration，由系統管理者從首頁的管理服務開啟。「綁定清單」列出在職、留職停薪，以及離職但仍保留綁定的員工。清單可依姓名、員編或單位搜尋，也可篩選已綁定、未綁定、資料不齊與離職仍綁定。主檔資料只顯示身分證字號與出生日期是否已登錄，不顯示內容。按「解除綁定」須選擇原因，可再填寫 200 字內的備註。解除後，該 LINE 帳號的所有登入立即結束，員工可重新比對並綁定。管理者不能解除自己的綁定。「綁定紀錄」由新到舊列出綁定、解除、驗證失敗與鎖定，每次載入 50 筆，可依事件類型與員工篩選。驗證失敗只記錄原因，以及證件號碼所屬的員工，不保存輸入的證件號碼或出生日期。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。新增的欄位不影響舊網頁。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-line-binding-admin.sql`。

「功能使用授權」使用 `add_feature_access` migration，由系統管理者從首頁的管理服務開啟。頁面上方的「功能」選單一律顯示，之後新增的功能在自己的 migration 登錄後即列入。「使用人員」先以一行摘要顯示依職務可使用的人數，以及院級主管、部級主管、系統管理者各幾人，預設收合，展開才列出人員。「個別指定」每人一列，顯示員工、單位、指定時間與指定人及備註。按「指定人員」可依姓名、員編或單位搜尋在職員工，須填寫 200 字內的備註。依職務已可使用或已被指定的員工會列出原因，無法選取。按「移除」須填寫原因。指定或移除完成後，對話框改顯示結果，按「完成」關閉。「授權紀錄」由新到舊列出最近 200 筆指定與移除，每筆一列。寬螢幕各列的欄位對齊成一行，窄螢幕或放大文字時同一列換成多行。被指定的員工離職或留職停薪後無法使用，該列會加註。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。在新網頁上線前，舊網頁的個人資訊面板對單位主管不顯示權限角色，其餘功能不受影響。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-feature-access.sql`。

「員工資料維護」使用 `add_line_profile_picture` 與 `add_employee_maintenance_read` migration。首頁管理服務的卡片依實際登入者的「功能使用授權」顯示，身分切換不影響。清單可依姓名或員編搜尋，選上層單位時含所有下層，人事狀態預設「在職」，可改看留職停薪、離職或全部，並顯示符合的人數。寬螢幕各列欄位對齊，窄螢幕或放大文字時換成多行。清單只標示身分證號與出生日期是否已登錄，不帶內容或地址。按「查看」開啟明細，分基本資料、任職、學歷、證照、聯絡、出勤與備註，完整顯示身分證號，窄螢幕改由下方滑出。任職列出現任與預定的主管職及任期；證照列出證號、效期與有效狀態，效期未登錄時標示「效期未登錄」；院內分機獨立一列；出勤列出打卡帳號（各卡機相同時合併為一行）。明細補充使用 `add_employee_maintenance_details` migration。新增與編輯使用 `add_employee_maintenance_edit` migration：清單上方的「新增員工」與明細的「編輯」在同一對話框開啟表單，分基本資料、任職、聯絡、出勤、學歷、證照與備註，寬度足夠時兩欄並排，窄螢幕或放大文字時單欄。日期以 UI SDK Date Input 輸入，只填一部分時擋下並提示；性別、人事狀態與需打卡用單選，單位、職務、職稱與聘用類別用選單，不使用自動填入。離職日只在選「離職」時出現，免打卡原因只在選「否」時出現。出生日期與人事狀態改動時，欄位下方顯示提醒。員工編號與身分證號新增時必填；編輯既有員工時，非系統管理者看到附鎖頭的鎖定欄，螢幕閱讀器另讀出「只有系統管理者可以修改」；編輯自己時人事狀態也以鎖定欄顯示。欄位在輸入時即時檢查，修正後立即清除；儲存時把焦點移到第一個錯誤，資料庫回傳的重複或權限錯誤顯示在對應欄位。有未儲存的變更時，Esc 或點對話框外不會關閉並提示，按鈕改為「放棄變更」；編輯時取消回到明細。儲存成功後改顯示明細與「已新增員工。」或「已儲存。」，並重新讀取清單。明細最下方列出最近 50 筆異動紀錄，含時間、操作者（資料庫直接修改另外標示）與各欄變更。大頭照取自 LINE 登入時驗證過的 ID token，每次登入更新，LINE 沒有照片時清除，解除綁定也一併清除。只存網址，顯示時載入 200 × 200 的 `/large`，失敗或沒有照片時顯示人像圖示。記錄照片失敗不影響登入，既有綁定不回填，員工下次以 LINE 登入後才有照片。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 依序套用 migration 並寫入 journal，最後推送網頁。舊網頁不呼叫新函式，不受影響。資料範圍與學歷、證照編輯使用 `scope_employee_maintenance` migration：系統管理者可查看及編輯全院員工，其他使用者限本人所屬單位與有效主管指派的單位，各含所有下層，範圍外的員工不列出也無法開啟；非系統管理者編輯自己時單位以鎖定欄顯示。明細頁首顯示大頭照、姓名、員編與人事狀態，寬度足夠時內容分兩欄，LINE 只顯示是否已綁定，備註有內容時才列出，異動紀錄預設收合並顯示筆數。表單的區塊名稱在寬螢幕列在左側並隨捲動停留，窄螢幕改為欄位上方的色帶；必填欄位以星號標示，格式說明寫在 placeholder，輸入時即時檢查，離開欄位時才朗讀錯誤。性別必填，只有男、女。學歷與證照各以「新增學歷」「新增證照」加列，最多 20 筆，每列有移除按鈕；新增或移除後焦點移到新列或新增按鈕。學歷可勾選一筆最高學歷，證照種類只列啟用中的種類，勾選「永久有效」時停用迄日。一次儲存在異動紀錄記為一筆，學歷與證照逐筆列出新增、刪除或修改前後。主管職與打卡帳號使用 `edit_employee_managers_and_punch_accounts` migration，只出現在系統管理者的表單：「主管職」區塊位於任職之後，以「新增主管職」加列，最多 10 筆，每列選單位、角色與起迄日。角色以單選呈現，院級為主管與副主管，其他單位為主管與代理主管，換單位後不適用的角色會清空重選。任期與表單內其他列或他人的指派重疊時，即時列出對方與任期；院級簽核設定使用中的指派沒有移除按鈕，改顯示附鎖頭的說明。主管職改動時，區塊下方提醒生效範圍。出勤區塊另有打卡帳號，以數字鍵盤輸入。打卡帳號已對應給其他員工時顯示錯誤；輸入新帳號時，欄位下方列出卡機名單上的姓名，帳號不在名單、姓名不同或到職日前已有打卡時以提醒框顯示，離開欄位時朗讀。各卡機帳號不同而欄位留空時，說明留空會維持現狀。主管職與打卡帳號的變更和其他欄位記在同一筆異動。部署時先套用 migration 再推送網頁，舊網頁不送這些欄位，不受影響。`remove_zk_number_from_employee_maintenance` migration 起，明細與表單不再出現舊打卡編號，資料庫欄位與既有值保留；較早的頁面送出的舊打卡編號不會寫入。`add_leave_requests` migration 在明細的出勤之後加上「特休」區，列出起始餘額與設定時間、目前餘額、簽核中時數與下次發放；未設定時顯示「未設定」，沒有到職日時說明無法發放。「設定起始餘額」開啟小對話框，以 UI SDK NumberInput 輸入 0 到 2400 小時（以 0.5 小時為單位，兩側有減少與增加按鈕，離開欄位時對齊到 0.5 小時）與備註，送到 `/api/employees/annual-leave` 經 `hr.employee_annual_leave_save` 儲存。有未儲存的變更時按鈕改為「放棄變更」，儲存後回到明細並顯示「已儲存特休起始餘額。」。除系統管理者外，查看自己的明細時不顯示這個按鈕。回復時先切回先前的網頁部署，再以 `psql -1` 依序執行 `database/tools/rollback-employee-maintenance-zk-number.sql`、`database/tools/rollback-employee-maintenance-managers.sql`、`database/tools/rollback-employee-maintenance-scope.sql`、`database/tools/rollback-employee-maintenance-edit.sql`、`database/tools/rollback-employee-maintenance-details.sql`、`database/tools/rollback-employee-maintenance-read.sql` 與 `database/tools/rollback-line-profile-picture.sql`。

「卡機名單查核」使用 `add_punch_roster_check` migration，由系統管理者從首頁的管理服務開啟，依實際登入判斷，身分切換不影響。頁面只讀取資料，不修改資料庫，可重複檢查來處理異常。上方「查核結果」顯示需處理與提醒的項目數、檢查時間，以及下一個可用的打卡帳號；按「重新檢查」重新讀取，等待時顯示共用遮罩。「卡機狀態」每台卡機一張卡片，列出最後回報、名單同步時間、名單人數、已保存與卡機上的打卡筆數及時鐘誤差。「待處理項目」以 UI SDK Accordion 依檢查分組，標題列出需處理與提醒的筆數，有需處理項目的分組預設展開，可同時展開多組，收合的內容仍可用瀏覽器的頁內搜尋找到。每筆項目以卡片列出事實、可能原因與處理步驟，涉及員工時附「開啟員工資料」，找不到員工時附姓名搜尋；連結開啟員工資料維護並帶入該員工的明細或搜尋條件（人事狀態改為「全部」），返回按鈕回到查核頁。沒有發現問題的檢查收合列在最下方。檢查規則與時間範圍見[資料庫說明](../database/README.md#卡機名單查核)。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。舊網頁不呼叫新函式，不受影響。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-punch-roster-check.sql`。

「打卡紀錄」使用 `add_my_attendance` migration，位於首頁的個人服務，所有員工都能開啟，顯示登入者本人的出勤；系統管理者切換驗收身分時，月份範圍、統計、月曆與當日明細都改為驗收對象的資料，頁首橫幅標示驗收身分，切換結束或失效時顯示錯誤並提示切回本人。上方以上個月、下個月切換月份（網址 `?month=YYYY-MM`），最早到第一筆打卡或已生效班表的月份（不早於到職日），最晚到本人已生效班表的最後一個月（至少到本月）；下方列出應出勤班數及遲到、早退、缺卡次數，以及打卡資料更新時間。「判定方式」預設收合，說明比對規則。「出勤月曆」使用 UI SDK Calendar，月份跟隨上方切換，鍵盤只在當月移動。已開始的班次依序以圖示標示每次上班與下班，一般班次 2 個，中間相隔 3 小時以上的多段班次每多一次相隔再加 2 個（正常、遲到／早退、缺卡、尚未打卡、同步中），尚未開始或免打卡的班次顯示班別代號，休假顯示「休」，下方附圖例；圖示對輔助科技隱藏，日期另讀出整句狀態。大字級的窄月曆會限制格內字級，避免日期溢出。點選日期後，「當日明細」列出班次與時段、上下班打卡與判定及其他打卡，跨午夜的時間標示「次日」，並提供補打卡、請假/調班按鈕；不能使用時按鈕停用但可取得焦點，下方說明原因；可用時分別連到「補打卡」「請假/調班」並帶入該日（`?date=`）。核准的補打卡在明細註明補打卡與原打卡時間，簽核中的一端註明「補打卡簽核中」。`add_leave_requests` migration 起，統計另列本月請假時數，整班請假的日子在月曆標示「假」（圖例「假 請假」），明細的「請假」列出已核准的時數與假別，簽核中的請假以「請假簽核中」連結開啟該件申請，「判定方式」補充請假的判定。寬螢幕月曆與明細左右並排，窄螢幕上下排列，觸控點選且明細在畫面外時捲到明細。窄卡片或放大文字時，明細的標籤改排在內容上方。判定規則見[資料庫說明](../database/README.md#打卡紀錄)。沒有資料庫的原型模式維持功能入口預覽。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。舊網頁不呼叫新函式，不受影響。月曆與未來班表使用 `show_future_roster_in_my_attendance` migration，先套用 migration 再推送網頁；跟隨身分切換使用 `follow_identity_switch_in_my_attendance` migration，判定範圍延長與取消待查使用 `judge_attendance_by_confirmed_windows` migration，同樣先套用 migration 再推送網頁。多段班次中間的打卡使用 `judge_punches_around_shift_breaks` migration，需先推送網頁再套用 migration（網頁對沒有 `breaks` 的資料照常運作，舊網頁不認得中間的打卡），設計見[兩段班中間打卡設計](../docs/superpowers/specs/2026-12-22-shift-break-punches-design.md)；回復時先以 `psql -1` 執行 `database/tools/rollback-shift-breaks.sql`。回復其他異動時先切回先前的網頁部署，再以 `psql -1` 依序執行 `database/tools/rollback-attendance-windows.sql`、`database/tools/rollback-my-attendance-identity-switch.sql`、`database/tools/rollback-my-attendance-future-roster.sql` 與 `database/tools/rollback-my-attendance.sql`。

「單位出勤」使用 `add_unit_attendance` migration，位於首頁的管理服務，網址為 `/unit-attendance`。卡片與內容依使用權和主管指派顯示，系統管理者切換驗收身分時改依驗收對象。`?unit=` 選單位、`?date=` 選日期，`?view=month` 顯示該日期所在的月份，`?person=` 與 `?month=` 開啟一位同仁的月份，返回時保留檢視、單位與日期。日期、單位或同仁不合法或超出範圍時顯示找不到頁面。本機合成員工沒有已生效班表，需先植入合成資料才看得到班次。

「月報與月結」使用 `add_monthly_report` 與 `add_monthly_report_charts` migration，位於首頁的管理服務，網址為 `/monthly-report`。卡片與內容依實際登入的使用權顯示，不隨身分切換改變。`?month=` 選月份（省略時為本月），`?unit=` 選單位（含下層單位）。預設顯示統計圖表，`?item=` 選項目（`late` 遲到、`overtime` 加班、`balance` 剩餘假，省略時為上班工時），`?members=` 顯示該單位的同仁；切換項目與單位只更新網址，換月份才重新查詢。`?view=shifts` 顯示班別統計。參數不合法、沒有使用權時顯示找不到頁面。匯出由 `/api/monthly-report/export` 以相同條件重新查詢後產生，回應不快取。

「補打卡」使用 `add_punch_corrections` migration，位於首頁的個人服務（`/corrections`），所有員工都能開啟；系統管理者切換驗收身分時顯示驗收對象的班次與申請，送出與取回以驗收對象執行並記錄切換。頁首摘要顯示該月需補打卡的班數與簽核中的件數，以上個月、下個月切換本月與上個月（`?month=YYYY-MM`），上個月還有缺卡或被退回的補打卡時，在「上個月」按鈕顯示件數。「需補打卡的班次」列出還有可申請一端的班次，按「申請」開啟對話框：勾選上班或下班（含多段班次中間要打的卡）、以 UI SDK TimeInput 填時間（跨午夜註明「次日」）、填原因並預覽簽核路徑，欄位在離開後或送出時即時檢查，送出失敗時焦點移到第一個問題；送出後在對話框顯示結果，按「完成」才重新整理。「我的申請」列出該月的申請，`?case=ID` 開啟申請明細，可取回或修改後重新送出；`?date=YYYY-MM-DD` 開啟當天的申請對話框，當天沒有可申請的一端時轉到當天最近一件申請。請求送到 `/api/corrections`，經 `hr.my_punch_corrections` 處理。「主管簽核」以「班表」「補打卡」連結分頁切換（`?type=roster`、`?type=corrections`），各自顯示待處理件數，只有補打卡有待辦時 `/approvals` 預設開補打卡；補打卡分頁列出待我簽核、知會與最近處理，`?type=corrections&case=ID` 開啟案件明細，核准、退回、駁回沿用班表的確認對話框，送到 `/api/approvals` 經 `hr.my_approval_cases` 處理。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不呼叫新函式，不受影響。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-punch-corrections.sql`，申請資料會一併刪除，需要保存時先匯出。

「請假/調班」使用 `add_leave_requests` migration，位於首頁的個人服務（`/leave`），所有員工都能開啟；系統管理者切換驗收身分時顯示驗收對象的申請，送出與取回以驗收對象執行並記錄切換。頁首摘要顯示特休餘額、簽核中件數與本月請假時數，下方列出特休簽核中與可再申請的時數及下次發放，未設定起始餘額時提示洽人事；以上個月、下個月切換月份（`?month=YYYY-MM`），範圍為近一年到往後一年，本人已生效班表或長假（簽核中或已核准）更晚時到那個月。「申請請假」開啟對話框：以 UI SDK Select 選假別、DateInput 與 TimeInput 填開始與結束，填妥後向 `/api/leave` 試算時數與受影響班次（只計班表上的上班時段），開始早於現在時出現必填的補申請原因，另可填請假說明，最後一行說明簽核人。欄位在離開後或送出時即時檢查，送出失敗時焦點移到第一個問題，送出後在對話框顯示結果。「我的申請」列出該月的申請與狀態，`?case=ID` 開啟申請明細，可取回或修改後重新送出；`?date=YYYY-MM-DD` 開啟當天的申請對話框，當天不能請假時說明原因。請求經 `hr.my_leave_requests` 處理。「主管簽核」的分頁依序為「班表」「補打卡」「請假/調班」「個人資料」，請假/調班為 `?type=leave`，列出待我簽核、知會與最近處理，`?type=leave&case=ID` 開啟案件明細，核准、退回、駁回沿用補打卡的確認對話框。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不呼叫新函式，不受影響。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-requests.sql`，請假申請與特休起始餘額會一併刪除，需要保存時先匯出。

調班與代班人使用 `add_shift_swaps` migration。「請假/調班」的按鈕改為「新增申請」，對話框上方以「請假／調班」單選切換兩份表單（切換時保留已填內容，修改後重新送出時只顯示原類型）。調班表單選調班日期、以姓名搜尋同單位的調班對象、選對象日期，填調班說明（選填），選齊後即時顯示「交換後的班表」，有問題時說明原因並停用送出；整班請假且只涵蓋一個班次時，請假表單出現選填的代班人與「代班後的班表」。兩者都先由對方確認：對方在頁面上方的「待我確認」看到申請並同意或不同意（不同意須填原因），申請人的「我的申請」顯示「待 姓名 確認」或「對方不同意」。「主管簽核」的請假/調班分頁同時列出調班卡片（「調班 X ↔ 對象 Y」），請假卡片註明代班人；案件明細顯示班表變更，並以表格列出涉及每個人當月的核准前、核准後工時與變動，窄卡片改為逐人區塊；簽核關卡的確認關顯示「確認」。核准後的新生效班表在「班表編輯」週表與當日明細標示「調班」或「代班」，申請人、對象、代班人與處理過的主管另有「查看申請」。部署時先套用 migration 再推送網頁，舊網頁不送調班與代班人，不受影響。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-shift-swaps.sql`，調班案件、確認紀錄與代班人會一併刪除，已產生的生效班表保留。

「請假/調班」的版面與請假時間使用 `list_leave_days` migration。頁首下方一列顯示特休餘額、該月請假時數與「新增申請」；下方的「單位班表」沿用「班表編輯」的月曆，只顯示已生效的班表，預設全單位、本人的班以紅色標示並加「我」標籤，每格列出上班人數與時段軌道，點選日期在旁列出當日排班時間軸，新增申請帶入所選日期。月份列以純圖示的上個月、下個月與月份欄位切換（`?month=YYYY-MM`），不提供月／週切換與班次編輯。單位班表需要雲端草稿設定（`HR_ROSTER_CLOUD_DRAFTS=1` 或本機模式），讀不到時顯示空狀態。請假表單的開始與結束各以兩個 UI SDK Select 選日期與時間：日期只列本人已生效班表上的上班日（開始限該月，結束可到最後一個已生效月份），時間為該班上班時段的半小時格與班次本身的上下班時間，跨午夜標示「次日」；改選開始日期帶入整班，觸控螢幕以底部面板開啟選單。部署時先套用 migration 再推送網頁，舊網頁不讀新欄位。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-days.sql`。

逐班代班人使用 `add_leave_substitutes` migration。請假試算的每個受影響班次下方有選填的「代班人」下拉選單（UI SDK Select，手機為底部面板），選項為「不指定」與今天起那天可代班的同單位同仁，沒有人時寫「當天沒有可代班的同仁」；跨天與只請部分時段的請假都可以選，選了之後即時顯示「代班後的班表」，有問題時在該班下方說明原因且不能送出，簽核路徑在主管前列出每位代班人的確認關。請求以 `substitutes`（每班的日期與代班人）送到 `/api/leave`，舊頁面送出 `substituteId` 或 `purpose` 時回覆 409「頁面已更新，請重新整理後再試。」。「我的申請」顯示「待 A、B 確認」，申請明細以標籤列出每位代班人的待確認、已同意或不同意與班表變更；代班人在「待我確認」只看到自己要接的班。調班與請假在任何一位主管核准前都能取回。畫面矮或文字放大（高度不到 30em）時，申請對話框的標題、請假／調班切換與按鈕跟著欄位一起捲動。部署時先套用 migration 再推送網頁。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-substitutes.sql`。

長假使用 `add_long_leave` migration。請假表單在假別上方以「依班次／長假」單選切換，長假以 UI SDK DateInput 填開始日與結束日（與員工資料的日期欄位相同，離開欄位後才檢查），不列特休。試算與送出以 `byDay`、`firstDate`、`lastDate` 送到 `/api/leave`，不能和 `startsAt`、`endsAt` 混用。長假的共用判斷在 `lib/long-leave.ts`：班表、單位班表與主管簽核用它標示長假並排除上班人數。部署時先套用 migration 再推送網頁；舊網頁搭配新資料庫仍可使用。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-long-leave.sql`。

銷假使用 `add_leave_cancellation` migration。已核准的請假明細有「申請銷假」，對話框以單選切換「全部銷假／提前結束」（只有一種可用時不顯示切換），提前結束時長假以 DateInput 填最後請假日，依班次以下拉選單選最後請假的班次。試算與送出沿用 `/api/leave` 的 `leaveQuote` 與 `leaveSubmit`，改送 `cancelCaseId`，提前結束另送 `lastDate`，不能和請假欄位混用。代班人在「待我確認」同意或不同意，主管在「主管簽核」的請假/調班分頁處理。元件在 `components/leave-cancellation.tsx`，可用的方式、期限與文字在 `lib/leave-cancellation.ts`。部署時先套用 migration 再推送網頁；舊網頁搭配新資料庫仍可使用。回復時先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-cancellation.sql`。

若須停止驗收，撤銷專用資料庫角色的登入與函式權限，撤除 Vercel 的正式名冊設定並回復部署。撤銷 P271 的驗收授權時保留授權歷史。

## Email 通知

每小時檢查一次輪到誰處理的事項，以 Gmail 寄信通知。通知對象包括各類簽核的主管、請假代班、調班與銷假的確認人，以及可送出單位班表的主管。加班申請與加班的補打卡以「加班申請待您簽核」「加班補打卡待您簽核」通知，信中不放加班原因。收件地址取自員工資料的電子郵件，沒有留信箱的人不寄。同一件事同一人只寄一次，失敗最多重試 3 次。每人每次合併成一封信，逐件說明事項並附開啟連結，頁尾附首頁連結與 QR Code。判定規則與資料表見 `add_email_notifications` migration。

`web/vercel.json` 的 Vercel Schedules 排程 `email-notifications` 每小時以 GET 呼叫 `/api/cron/email-notifications`，只在 Production 執行。Vercel Production 需設定以下伺服器端變數，值不得寫入程式或紀錄：

- `GMAIL_USER`：寄件的 Gmail 帳號，信件寄件人顯示為「WJCCH 人資工作台」。
- `GMAIL_APP_PASSWORD`：該帳號的應用程式密碼，需先開啟兩步驟驗證；空白會自動去除。
- `CRON_SECRET`：排程呼叫時以 `Authorization: Bearer` 帶入，不符時回 401。

應用程式密碼錯誤或未設定時，該次檢查記為失敗並寫明原因，不消耗重試次數，更正後下一次照常寄出。Vercel Hobby 方案的排程會在整點後 15 分鐘內執行。也可在 Vercel 專案的 Schedules 頁按「Run」立即執行一次。

本機以 `HR_LINE_TEST=1` 與暫設的 `CRON_SECRET` 啟動後，呼叫 `/api/cron/email-notifications` 會檢查 `wjcch_db_test.hr`。本機沒有設定 Gmail 變數時不寄信，改把每封信存成 `.local/email-outbox/` 的 HTML 檔，可直接用瀏覽器開啟預覽版面與 QR Code。

部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。回復時先從 `web/vercel.json` 移除排程並重新部署，再以 `psql -1` 執行 `database/tools/rollback-email-notifications.sql`，發信紀錄會一併刪除。

系統管理者在首頁管理服務的「發信紀錄」（`/admin/email-log`）查看今日寄出與失敗封數、最近 24 次檢查、每封信件與信中事項，以及有待辦卻未留電子郵件的人。「立即檢查」執行一次和排程相同的檢查並真的寄出，記錄執行人；本機同樣寫入 `.local/email-outbox/`。讀取由 `add_email_log` migration 的 `hr.admin_email_log` 提供，只讀資料，限系統管理者。回復時先回復網頁部署，再以 `psql -1` 執行 `database/tools/rollback-email-log.sql`；要連同排程一起移除時，先執行此檔，再執行 `rollback-email-notifications.sql`。

## 先前的雲端 LIFF 合成資料測試

Vercel 的 `wjcch-hr-liff-test` 是前期使用的獨立測試專案，以下保留歷史驗收方式。當開發用 LIFF 的 Endpoint 設為 [Vercel HTTPS 入口](https://wjcch-hr-liff-test.vercel.app/liff) 時，使用 LINE 開發頻道的管理員或測試者帳號驗收。兩端使用同一 LINE 帳號時，完成一次綁定後都應顯示相同的合成員工帳號。

- 首次綁定使用畫面提示的合成證件 `Z000000001` 和生日 `1992-06-15`，核對 `LTEST1001` 後按「確認並綁定」。
- 以另一個尚未綁定的測試 LINE 帳號驗收留職停薪，使用合成證件 `Z000000005` 和生日 `1990-10-25`，核對 `LTEST1005`。
- [從打卡紀錄進入](https://wjcch-hr-liff-test.vercel.app/liff?returnTo=%2Fattendance) 時，登入後應直接載入該功能入口。

Vercel 測試專案使用 `LINE_LIFF_ID` 與 `LINE_LOGIN_CHANNEL_ID`。兩項皆為識別碼，由測試專案的環境設定提供。伺服器以 LINE 的驗證 API 檢查憑證及其適用頻道，回傳驗證結果。

雲端合成資料驗收使用獨立的 Supabase `wjcch-hr` 專案。資料庫依序載入 `database/tools/setup-line-web-cloud-fixtures.sql`、既有 LINE 綁定 migration，以及 `database/tools/line-web-test-functions.sql`。Vercel 以伺服器端敏感環境變數 `HR_LINE_CLOUD_TEST_DATABASE_URL` 提供測試角色的交易連線池網址，並以 `HR_LINE_CLOUD_TEST_CA` 提供驗證 TLS 連線的 Supabase 憑證。只有既有的 LIFF 測試網域啟用此流程。後端驗證真實 LINE 憑證後，首次登入進入合成員工比對，已綁定時直接進入工作台。

- 官方帳號聊天室的 Rich Menu 與員工群組內的 LIFF 連結可以指向同一入口。桌機瀏覽器的 LINE 授權方式以院方確認的流程為準。 [圖文選單說明](https://developers.line.biz/en/docs/messaging-api/rich-menus-overview/) · [開啟 LIFF](https://developers.line.biz/en/docs/liff/opening-liff-app/)
- 後端驗證 LINE ID token，使用驗證結果中的 LINE 使用者 ID 查詢綁定。首次綁定採證件號碼與出生日期比對，在職及留職停薪員工皆可登入。正式串接前需確認員工資料缺漏的處理與個資告知。 [LINE 後端驗證](https://developers.line.biz/en/docs/liff/using-user-profile/) · [個人資料保護法](https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=I0050021)
- 正式綁定與人資授權依後續確認接入。隔離測試已驗證資料庫綁定、離職撤權及重綁，管理清單和主管及簽核權限另行驗收。
