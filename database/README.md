# HR 資料庫與維護

## 目的地與帳號

| 環境 | 位置 | 實體資料庫 | 應用 schema |
|---|---|---|---|
| 本機主庫 | `localhost:5432`，容器 `wjcch` | `wjcch_db` | `hr` |
| 本機隔離測試 | 同一 PostgreSQL instance | `wjcch_db_test` | `hr` |
| 雲端 | Supabase `wjcch`，ref `tbulauezaixdjzdcqsem` | `postgres` | `hr` |

production 只使用雲端。只有開發／測試及人工維護本機資料庫時，才需要本機 PostgreSQL；正式機啟動 collector 不執行初始化或本機資料庫探測。

`hr` 擁有該 schema、表與 sequence；`hr_collector` 只取得收集所需權限。兩者都沒有 SUPERUSER、CREATEDB、CREATEROLE、REPLICATION 或 BYPASSRLS。

人事主檔包括部門、員工、職稱、職務、聘用類別、主管、學歷、證照與卡機身分對照。打卡資料另有三張業務表。`collector_target` 存放目的地 UUID，migration journal 為 `db_migrations.hr`。資料關係與證照效期見 [人事整合](personnel/README.md)。

所有業務表啟用 RLS。收集相關 policy 僅授予 hr_collector，人事表僅限維護角色存取。查詢 view 使用 SECURITY INVOKER，批次寫入函式的執行權限另行授予。

## 密碼與連線

Schema 管理密碼留在維護環境，執行密碼位於可獨立搬移的 collector 目錄內，全部不進 Git：

| 檔案（相對於專案根目錄） | 用途 |
|---|---|
| `.local/database/secrets/hr_local_password` | 本機 schema 維護角色 hr |
| `.local/database/secrets/hr_supabase_password` | 雲端 schema 維護角色 hr |
| `collector/.local/database/secrets/hr_collector_local_password` | test 執行帳號 |
| `collector/.local/database/secrets/hr_collector_supabase_password` | production 執行帳號 |

執行容器只掛載選定模式的執行密碼。兩種 compose 將它掛到共同路徑 `/run/secrets/collector_database_password`；production 另掛載公開 CA `collector/.local/database/certs/supabase-ca.crt`。正式機只需要完整 `collector/`，目錄內不包含 schema 管理密碼。

DBeaver：本機使用 Host `localhost`、Port `5432`、Database `wjcch_db`、User `hr`。雲端使用 Host `aws-0-ap-northeast-1.pooler.supabase.com`、Port `5432`、Database `postgres`、User `hr.tbulauezaixdjzdcqsem`，並啟用 CA 及 verify-full。

## 初始化與驗證

從原始專案根目錄操作。維護連線由參數指定私密檔案，不把密碼放在命令列。首次初始化才執行 configure，既有正式機只搬移現有執行密碼。

```powershell
# 建置執行映像與隔離測試工具
docker build --target runtime -t wjcch-collector:hr-modes collector
docker build --target test -t wjcch-collector-test:hr-modes collector
.\scripts\hr-db.ps1 configure
# 輸入 db_owner 密碼檔的本機路徑（不是密碼內容）
$adminPasswordFile = Read-Host '本機 db_owner 密碼檔路徑'
.\scripts\hr-db.ps1 migrate -Test -LocalAdminPasswordFile $adminPasswordFile
.\scripts\hr-db.ps1 verify
.\scripts\hr-db.ps1 migrate -LocalAdminPasswordFile $adminPasswordFile
.\scripts\hr-db.ps1 verify-runtime
```

`migrate` 核對初始化 baseline，再依檔名順序套用尚未記錄的 migration；每個已套用檔案必須與 journal checksum 一致，否則停止。SQL 以 `SET LOCAL ROLE hr` 建立應用物件，extension 等前置作業與管理紀錄由維護角色執行。已套用版本保留原文；詳見 [migration 規則](migrations/README.md)。

| 維護指令 | 行為 |
|---|---|
| `configure` | 準備本機私密檔與權限，已有密碼不重新產生 |
| `migrate` | 建立或核對 baseline，並套用缺少的後續 migration |
| `verify` | 只在 `wjcch_db_test` 執行合成資料測試。一般案例 rollback，跨連線的 LINE 綁定測試會提交合成資料並在結束時清除 |
| `verify-runtime` | 實際執行帳號的寫入／rollback 與越權拒絕檢查 |
| `fingerprint` | 唯讀計算 raw_punch 筆數與 SHA-256 |
| `backup-queue` | 以 SQLite backup API 備份本機佇列，不連卡機或 PostgreSQL |

雲端維護使用 `-Cloud -CloudAdminEnv <私密連線檔> -CloudCa <CA路徑>`。連線檔需有 `MIGRATION_DATABASE_URL`，使用 wjcch 的 db_owner 維護角色；工具拒絕其他專案。雲端更新前，須先通過相同全部 migration hashes 的本機隔離測試。只有 verify 需要測試映像，其餘維護指令使用執行映像。

## 初始系統管理者

套用系統管理者授權 migration 並確認本機驗收後，由具授權的資料庫維護人員執行。先確認目標資料庫、員編與員工的有效 LINE 綁定。以下為本機主庫指定 `P271` 的指令。

```powershell
Get-Content -Raw -Encoding UTF8 database/tools/initialize-system-admin.sql |
  docker exec -i wjcch psql -X -w -U db_owner -d wjcch_db -v employee_no=P271
```

授權記錄以 `employee_id` 關聯，包含授權來源、時間與資料庫維護身分。重跑會保留同一筆有效的初始授權。若初始授權已撤銷，交接或復原由受授權的維護人員在交易中記錄撤銷時間與維護身分，核對接任員工的有效 LINE 綁定，再以 `maintenance` 來源新增授權。保留原有記錄供查核。

### P271 角色切換

這是有資料庫維護權限的人員用來切換 P271 驗收權限的步驟。

1. 開啟 [Supabase `wjcch` 的 SQL Editor](https://supabase.com/dashboard/project/tbulauezaixdjzdcqsem/sql/new)，確認專案是 `wjcch`，目標是 `postgres.hr`。
2. 執行下方 SQL。將 `enable_admin` 設為 `false` 會撤銷 P271 目前的管理者授權，設為 `true` 則在有效 LINE 綁定下恢復授權。結果中的 `is_admin` 應等於所設定的值。
3. 用同一個 P271 LINE 帳號重新整理 [Vercel 班表](https://web-three-coral-4cwibhtp88.vercel.app/roster)。授權有效時可看全院排班單位。撤銷後，名冊依 P271 的員工身分與現有主管指派判定。原有 LINE 綁定可繼續使用。

```sql
BEGIN;
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DO $toggle$
DECLARE
  enable_admin constant boolean := false; -- 改為 true 後執行可恢復管理者授權
  pilot_id integer;
  pilot_status hr.employee.employment_status%TYPE;
BEGIN
  IF current_database() <> 'postgres' THEN
    RAISE EXCEPTION '資料庫名稱須為 postgres，請確認目前專案是 wjcch';
  END IF;

  LOCK TABLE hr.system_admin_grant IN SHARE ROW EXCLUSIVE MODE;
  SELECT e.employee_id, e.employment_status INTO STRICT pilot_id, pilot_status FROM hr.employee AS e
  WHERE e.employee_no = 'P271' FOR SHARE;

  IF NOT EXISTS (
    SELECT 1 FROM hr.system_admin_grant
    WHERE employee_id = pilot_id AND source = 'initial'
  ) THEN
    RAISE EXCEPTION 'P271 尚無初始管理者授權紀錄';
  END IF;

  IF enable_admin THEN
    PERFORM 1 FROM hr.employee_line_binding
    WHERE employee_id = pilot_id AND provider_id = '2005826039' AND revoked_at IS NULL
    FOR SHARE;
    IF NOT FOUND OR pilot_status NOT IN ('active', 'on_leave') THEN
      RAISE EXCEPTION 'P271 必須有有效 LINE 綁定及可登入的在職狀態';
    END IF;
    INSERT INTO hr.system_admin_grant(employee_id, source)
    VALUES (pilot_id, 'maintenance')
    ON CONFLICT (employee_id) WHERE revoked_at IS NULL DO NOTHING;
  ELSE
    UPDATE hr.system_admin_grant
    SET revoked_at = clock_timestamp(), revoked_by = session_user
    WHERE employee_id = pilot_id AND revoked_at IS NULL;
  END IF;
END;
$toggle$;

SELECT employee_no, hr.has_system_admin_grant(employee_id) AS is_admin
FROM hr.employee WHERE employee_no = 'P271';
COMMIT;
```

重複執行同一方向不會新增重複授權。恢復時新增一筆 `maintenance` 授權，原先撤銷的紀錄保留。

## 台北時區設定

本機主庫、測試庫與雲端資料庫的預設時區皆為 `Asia/Taipei`。兩份設定依序為：

1. `settings/20261117031328_use_taipei_for_hr_sessions.sql`：HR 帳號及雲端後台角色。
2. `settings/20261117031603_set_database_timezones_to_taipei.sql`：資料庫預設時區。

新環境建立 hr 後再套用設定。本機分別在主庫／測試庫以 db_owner 執行；雲端在 wjcch/postgres 以平台 postgres 執行。新連線的 `SHOW timezone` 應為 `Asia/Taipei`。

`timestamptz` 保存絕對時間，依連線時區顯示；`01:09+00` 與 `09:09+08` 是同一時間點。不要對原始打卡另加八小時。已開啟的工具可重新連線或執行 `SET TIME ZONE 'Asia/Taipei'`；客戶端若自行指定 UTC，仍須調整客戶端。

## 備份與還原

```powershell
.\scripts\hr-db.ps1 backup-queue
```

佇列副本與完整性檢查報告放在 `.local/database/backups/`。備份涵蓋原始紀錄與各目的地送達進度，可在 writer 運行時產生一致副本；實際替換佇列前必須先停止 collector。

PostgreSQL 使用標準 schema 備份／還原流程，由維護者以管理連線操作，涵蓋 hr、必要的 migration journal、角色授權及 sequence。先在隔離資料庫驗證，確認來源／目標與內容後再切換；不要把來源資料直接覆蓋正在收集的目的地。

系統管理者可由工作台的「管理服務」進入「資料初始化」，一次清除全院所有月份的班表、申請與簽核。清除與保留的範圍見[資料初始化](#資料初始化)。執行前，請備份該節列出的 25 張表並在隔離庫驗證備份。資料庫會在同一筆交易內執行清除，成功提交後若需復原，請先暫停排班、申請、簽核與發信，再由維護者還原這 25 張表的資料。

私密備份、驗證報告與開發封存都保留在 `.local/`，留在維護環境，不作為日常操作入口。

## 班別時段版本

班表日可引用已發布的班別時段版本，並以該日的台北日期還原時段。自訂班次的起訖存於 `hr.roster_shift_segment`。班別以 `shift_type_id` 識別，`department_id` 為空值的是預設班別，有值的是該單位的專屬班別，同一範圍內代號不可重複。每日班次同時保存代號與 `shift_type_id`。

班別由系統管理者在「班別設定」維護，資料庫以 `hr.admin_shift_types` 讀取、`hr.admin_shift_type_save` 寫入，兩者都核對登入工作階段。維護者需要直接發布時，在交易中以 `hr` 執行 `hr.roster_publish_shift_type_version(shift_type_id, 起始分鐘陣列, 結束分鐘陣列, 操作者員工 ID)`，分鐘數從當日午夜起算。發布會切換該班別的目前版本，舊版仍可供原班表還原。班表選單由 `hr.roster_shift_options(單位 ID)` 提供：單位有啟用中的專屬工作班別時只列專屬班別，否則列預設班別，兩者都加上例假與請假。

套用版本化前備份 `hr.roster_shift_type`、`hr.roster_shift_type_segment`、`hr.roster_day` 及 `hr.roster_shift_segment`。若需回到原有結構，先用 `node database/tools/render-roster-shift-preset-rollback.cjs` 產生回復 SQL，在同版本的隔離庫驗證後，將 SQL 作為補償 migration 在單一交易執行。回復會重建每日時段、還原目前班別預設與原函式。核對每日起訖、送件快照和案件明細後，再恢復班表寫入。

單位班別使用 `20261204135542_add_unit_shift_types` migration。套用前備份 `hr.roster_shift_type`、`hr.roster_shift_type_version`、`hr.roster_shift_type_segment`、`hr.roster_day` 及 `hr.roster_shift_segment`，套用前後以 `database/tools/roster-day-times-checksum.sql` 核對每日時段不變。初始單位班別由 `database/tools/seed-unit-shift-types-2026-12.sql` 匯入，每個單位名稱須唯一對應一個啟用中的部門，且該單位尚無班別。撤回匯入用 `unseed-unit-shift-types-2026-12.sql`：已排用的班別改為停用，其餘刪除。回到原結構時，先確認沒有排用單位班別的班次，再以 `psql -1` 執行 `database/tools/rollback-unit-shift-types.sql`。回復後原本停用的預設班別會重新啟用。若還要回到版本化之前的結構，須先完成這項回復，再使用 `render-roster-shift-preset-rollback.cjs`。

`hr.roster_workspace_draft` 回傳的每筆班次帶 `effective`，表示是否來自已生效的班表版本。`hr.roster_unit_view(員工, 單位, 月份)` 提供所屬單位在職成員的唯讀班表，只回傳姓名、職稱、班別、時段與是否生效，不含備註與員工編號；非該單位在職成員取得空值。兩者來自 `20261204165015_add_roster_unit_view` migration，回復時以 `psql -1` 執行 `database/tools/rollback-roster-unit-view.sql`，不會變動任何班表資料。

`hr.verify_line_employee` 在證件號碼屬於在職或留職停薪員工、但員工主檔沒有出生日期時回傳 `birth_date_missing`，仍計入 5 次比對失敗；其餘比對不到的情況維持 `mismatch`。這來自 `20261207100000_report_missing_line_birth_date` migration，函式名稱、參數、回傳欄位與權限不變。部署時先更新網頁，讓網頁先認得新結果，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal。回復時以 `psql -1` 執行 `database/tools/rollback-line-birth-date-missing.sql`，不會變動員工或綁定資料。

## LINE 綁定管理

`20261207140000_add_line_binding_admin` migration 新增綁定紀錄 `hr.line_binding_event`，並在 `hr.employee_line_binding` 加上 `revoke_reason`（`device_change`、`wrong_person`、`resigned`、`other`）與 200 字內的 `revoke_note`。綁定表的觸發器在新增綁定時寫入 `bound`；`revoked_at` 由空值改為有值時寫入 `revoked`，並記下解除者、原因與備註。`hr.verify_line_employee` 每次比對失敗寫入 `match_failed`，原因分為 `unknown_id`、`birth_date_mismatch`、`birth_date_missing` 與 `ineligible`。證件號碼屬於員工時一併記下該員工。第 5 次失敗另寫入 `locked`。函式的回傳結果與次數規則不變，已鎖定或逾時的驗證不寫入紀錄。紀錄不保存輸入的證件號碼與出生日期。套用時依既有綁定的 `bound_at` 與 `revoked_at` 回填綁定及解除紀錄，先前的解除沒有原因。

網頁透過 `hr.admin_line_bindings`、`hr.admin_line_binding_events` 與 `hr.admin_line_binding_revoke` 存取。三者都以登入工作階段核對系統管理者授權，只授權給 `hr_web_pilot`。解除時鎖定該筆綁定：已解除回傳 409，解除自己的綁定回傳 422，成功後刪除依該綁定建立的登入工作階段。紀錄表與序列不開放給任何應用角色。維護者直接解除綁定時，在交易中以 `hr` 更新 `revoked_at` 和 `revoked_by_employee_id`，可一併填入原因與備註，觸發器會留下紀錄。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-line-binding-admin.sql`。回復會刪除綁定紀錄與解除原因、備註，需要保存時先匯出。綁定、解除狀態與登入本身不受影響。

## 功能使用授權

`20261208090000_add_feature_access` migration 新增功能清單 `hr.access_feature` 與個別指定 `hr.access_feature_grant`，並登錄 `employee_maintenance`（員工資料維護）：預設開放 `executive`、`department` 與 `admin`，可個別指定。

`hr.access_levels(員工)` 依目前的主管指派與系統管理者授權判定職務。`department_id = 1` 的有效指派為 `executive`，院級直屬部門（`parent_id = 1`）的有效指派為 `department`，其他有效指派為 `unit`，系統管理者授權為 `admin`。只有在職員工有職務，判定不參考職稱或部門欄位。`hr.access_feature_allowed(員工, 功能)` 在員工在職，且具功能的預設職務或有效指定時回傳 true。同一功能每位員工最多一筆有效指定。移除時記下時間、操作者與原因，原紀錄保留。

網頁透過 `hr.admin_access_features` 與 `hr.admin_access_feature_change` 存取，兩者以登入工作階段核對系統管理者授權。`hr.login_access_features` 回傳登入者可用的功能代碼，供後續功能頁判定。三者只授權給 `hr_web_pilot`，資料表與序列不開放給任何應用角色。指定時鎖定該員工：非在職或依職務已可使用回傳 422，已有有效指定回傳 409。移除時鎖定該筆指定，已移除回傳 409。同一 migration 改寫 `hr.line_web_pilot_staff_role`，只有院級直屬部門的主管回傳 `department`，其他單位主管回傳 `unit`。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-feature-access.sql`。回復會刪除功能清單與指定紀錄，需要保存時先匯出，並還原原本的 `hr.line_web_pilot_staff_role`。

## LINE 大頭照

`20261208100000_add_line_profile_picture` migration 在 `hr.employee_line_binding` 加上 `picture_url` 與 `picture_checked_at`，在 `hr.line_login_session` 加上暫存用的 `picture_url`。網址須以 `https://profile.line-scdn.net/` 開頭，路徑只含英數與 `._~/-`，不含 `..`，全長不超過 530 字元。PostgreSQL 正規式的次數上限是 255，所以長度另以 `char_length` 限制。綁定有照片時須有 `picture_checked_at`。已解除的綁定不得保留照片，觸發器在寫入 `revoked_at` 時清除兩欄。

網頁驗證 LINE ID token 後，以 `picture` 呼叫 `hr.line_web_pilot_picture(登入雜湊, 網址)`，沒有照片時傳入 null。函式只處理全院試用頻道的登入，再交給 `hr.record_line_picture`：已綁定的登入直接更新綁定；首次綁定先存在登入流程，`hr.confirm_line_binding` 建立綁定時一併帶入。不合格的網址回傳 false，不改變既有照片。本機隧道測試用 `hr.line_web_test_picture`，由 `database/tools/line-web-test-functions.sql` 建立。只有 `hr.line_web_pilot_picture` 授權給 `hr_web_pilot`。

回復時先切回不含此功能的網頁部署，並先回復員工資料維護，再以 `psql -1` 執行 `database/tools/rollback-line-profile-picture.sql`。回復會還原原本的 `hr.confirm_line_binding` 並刪除照片欄位，綁定與登入本身不受影響。

## 員工資料維護（查看、新增與編輯）

`20261208110000_add_employee_maintenance_read` migration 新增 `hr.employee_maintenance_list(登入雜湊)` 與 `hr.employee_maintenance_detail(登入雜湊, 員工)`。兩者以登入工作階段核對 `hr.access_feature_allowed(員工, 'employee_maintenance')`：沒有登入回傳 401，沒有權限回傳 403，明細找不到員工回傳 404。清單回傳單位樹（依路徑排序，只含底下有員工的單位）與全部員工，員工欄位只標示身分證號與出生日期是否已登錄，不含數值與地址；大頭照取自有效綁定。明細回傳完整主檔、單位路徑（不含院級根部門）、LINE 綁定時間與建立、更新時間，不含卡機編號。內部函式 `hr.employee_maintenance_overview` 與 `hr.employee_maintenance_record` 不開放給應用角色，兩個入口只授權給 `hr_web_pilot`。

`20261208120000_add_employee_maintenance_details` migration 只改寫 `hr.employee_maintenance_record`：明細另外回傳學歷（最高學歷在前）、證照（取自 `hr.v_employee_license`，含證號、效期與有效狀態）、現任主管職（`end_date` 為空，附單位路徑）、各卡機的打卡帳號與舊打卡編號 `zk_user_id`。清單、入口函式與權限不變，也不寫入資料。

`20261208130000_add_employee_maintenance_edit` migration 新增寫入入口 `hr.employee_maintenance_save(登入雜湊, 請求)` 與異動紀錄表 `hr.employee_change_event`。儲存函式核對登入與「員工資料維護」使用權（401／403），把員編與身分證號轉為半形、去空白並轉大寫，電話去除空白與「-」，電子郵件轉小寫，再依欄位規則檢查並回傳 `{ status, error, field }`。新增時員工編號與身分證號必填，有使用權的人都能填；建立後只有 `hr.has_system_admin_grant` 的系統管理者能改，其他人送出不同的值回傳 403。任何人都不能改自己的人事狀態。修改須帶讀取時的 `updatedAt`，資料已被他人更新時回傳 409；值與目前相同時不寫入。員編、身分證號與電子郵件重複時回傳 409 並標示欄位。停用的單位、職務、職稱與聘用類別不能新選，既有值可保留。

`hr.employee` 上的 `trg_employee_record_change` 在新增與每次欄位變更後寫入異動紀錄：操作者取自交易內的 `hr.employee_actor`，由儲存函式設定；資料庫直接修改的紀錄沒有操作者。單位記完整路徑，職務、職稱與聘用類別記名稱，身分證號與出生日期只記「已變更」。只動到 `updated_at` 的修改不記，既有資料不回填。清單另回傳 `canEditIdentity` 與表單選項，明細另回傳選項編號與最近 50 筆異動紀錄及總筆數。異動紀錄表不授權給任何應用角色，儲存入口只授權給 `hr_web_pilot`。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 依序執行 `database/tools/rollback-employee-maintenance-edit.sql`（刪除儲存函式、觸發器與異動紀錄表，把清單與明細函式還原成 `20261208120000` 時的版本）、`database/tools/rollback-employee-maintenance-details.sql`（把明細函式還原成 `20261208110000` 的版本）與 `database/tools/rollback-employee-maintenance-read.sql`。只回復新增與編輯時執行第一個即可，已新增或修改的員工資料保留；異動紀錄會一併刪除，須保留時先匯出。其餘回復只改寫或刪除函式，不影響資料。

`20261208140000_scope_employee_maintenance` migration 加上資料範圍與學歷、證照編輯。`hr.employee_maintenance_scope(員工)` 回傳可操作的單位：系統管理者為全院；其他人為本人所屬單位與 `hr.approval_active_assignments()` 中本人的有效主管指派單位，各含所有下層。`hr.employee_maintenance_reachable(員工, 對象)` 判斷對象是否在範圍內，`hr.employee_maintenance_units(單位陣列)` 依樹狀順序回傳單位與相對深度。清單只列範圍內的員工，篩選單位與表單單位也只含範圍內，另回傳啟用中的證照種類；明細與儲存的對象不在範圍內時回傳 404。新增或修改時單位須在範圍內，非系統管理者不能變更自己的單位（403）。性別改為必填（M／F）。儲存請求另帶 `education` 與 `licenses`（各最多 20 筆），依送出的內容新增、修改或刪除：學歷須填學校，同校同科系不重複，最高學歷最多一筆；證照須選種類且不重複，停用的種類只能保留，證號轉半形，永久有效不存迄日，迄日不得早於起日。錯誤另回傳 `index` 與 `part` 指出列與欄位。明細的學歷與證照另回傳編號。

`hr.employee_change_event` 新增 `transaction_id`（預設 `pg_current_xact_id()`），`hr.employee_change_add` 把同一交易、同一操作者對同一員工的變更併成一筆，一次儲存只記一筆。`hr.employee_education` 與 `hr.employee_license` 的觸發器把學歷與證照的新增、刪除與修改前後記入同一筆。功能說明改為「新增與編輯所屬單位員工的資料」。除此之外不新增、修改或刪除既有資料，權限不變。

回復時先切回不含資料範圍與學歷、證照編輯的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-employee-maintenance-scope.sql`：刪除學歷與證照的異動觸發器、範圍函式與 `transaction_id`，把清單、明細、儲存與異動觸發器還原成 `20261208130000` 的版本，還原功能說明並刪除 journal 列。已儲存的學歷、證照與異動紀錄保留。須再往前回復時，接著依上一段的順序執行。

`20261208150000_edit_employee_managers_and_punch_accounts` migration 讓系統管理者的儲存請求另帶 `managerRoles`（最多 10 筆，每筆 `id`、`unitId`、`role`、`start`、`end`）、`punchAccount` 與 `zkUserId`，三者須一起送出，其他人送出回傳 403。主管職依送出的內容新增、修改，未列出的現任與預定指派刪除；`approval_policy.hospital_manager_id` 使用中的指派不能刪除（409）。院級（`department_id = 1`）可指定 `head` 或 `deputy`，其他單位 `head` 或 `acting`，不符規則的既有角色在單位不變時可保留，停用的單位不能新選。檢查前鎖定 `hr.department_manager`，同單位的 `head` 與 `acting` 任期不得與表單內其他列或他人的指派重疊，與他人重疊時回傳 409 並列出對方與任期。打卡帳號轉半形並去空白，須為 1–24 位數字，寫入所有啟用中的卡機；已對應給其他員工時回傳 409。清空時刪除啟用卡機上的對照，停用卡機的對照保留，各卡機帳號不同而送出空值時維持現狀。`zkUserId` 以字串送出，須為 1–9 位數字，重複時回傳 409。主管職或卡機對照有異動時更新員工的 `updated_at`，讓過期的表單無法覆蓋。

明細的 `managerRoles` 改為現任與預定的指派（`end_date` 為空或不早於台北今天），附編號、起迄日與 `inPolicy`，另回傳各啟用卡機共用的 `punchAccount`。系統管理者的清單選項另含 `admin`：啟用的卡機、全部 `head` 與 `acting` 指派、啟用卡機上已對應的帳號，以及卡機名單與打卡中出現的帳號（名單姓名、是否在名單、首次打卡日）。`hr.department_manager` 與 `hr.employee_device_mapping` 的新觸發器把主管職與打卡帳號的新增、刪除與修改記入同一筆異動，直接在資料庫修改也會記錄。`hr.v_punch_employee` 不再以 `confirmed_at` 區分，對照適用該帳號的全部打卡，狀態只有 `matched` 與 `unmatched`，`candidate_*` 與正式欄位相同。不新增或修改資料表、欄位、索引、限制條件與權限，也不新增、回填或刪除資料。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-employee-maintenance-managers.sql`：刪除兩個觸發器與其函式，把 `hr.v_punch_employee` 還原成以 `confirmed_at` 區分 `history_pending` 的版本，把清單、明細與儲存函式還原成 `20261208140000` 的版本並刪除 journal 列。已儲存的主管職、卡機對照與異動紀錄保留。

`20261209110000_remove_zk_number_from_employee_maintenance` migration 讓員工資料維護不再處理舊打卡編號。明細不回傳 `zkUserId`；系統管理者的儲存請求只需一起送出 `managerRoles` 與 `punchAccount`，較早的頁面仍送出 `zkUserId` 時不讀取，新增時不寫入、修改時保留原值。`trg_employee_record_change` 的欄位清單移除舊打卡編號，直接在資料庫修改也不記入異動紀錄。`hr.employee.zk_user_id` 欄位、唯一限制與既有值都保留，不新增、修改或刪除資料，權限不變。

回復時先切回顯示舊打卡編號的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-employee-maintenance-zk-number.sql`：把明細與儲存函式還原成 `20261208150000`、異動觸發器函式還原成 `20261208140000` 的版本，並刪除 journal 列。須再往前回復時，先執行這個腳本，再依上一段執行。

## 卡機名單查核

`20261209200000_add_punch_roster_check` migration 新增三個唯讀函式，供系統管理者從「卡機名單查核」重複檢查卡機名單與打卡帳號，依結果到員工資料維護或卡機上處理。函式都是 `STABLE` 或 `IMMUTABLE`，PostgreSQL 不允許其中寫入；不新增或修改資料表、欄位、索引、限制條件與觸發器，也不新增、回填、修正或刪除資料。

- `hr.punch_name_key(text)`：把姓名做 NFKC 正規化並移除空白，用來比對卡機與員工姓名。卡機無法顯示的字（`?` 或 U+FFFD）比對任意字，整個姓名都無法顯示時不比對。
- `hr.punch_roster_findings()`：只看啟用中的卡機。目前名單為 `punch_device_user.last_synced_at` 不早於該卡機 `users_synced_at` 的使用者；新增或刪除使用者約 5 分鐘內反映，只改姓名在每日 03:30 對帳後反映。回傳檢查時間、各卡機狀態、下一個可用的 `9` 開頭四位帳號（名單、對照與打卡用過的最大值加一，尚未使用時為 `9001`，`9999` 已用時為空值），以及依下列順序排列的待處理項目。項目在問題處理後的下一次檢查即不再列出，無法處理的情況以時間範圍自然消失。

  | 檢查 | 條件 |
  |---|---|
  | `device_offline` | 超過 30 分鐘沒有回報 |
  | `roster_stale` | 超過 26 小時沒有完整同步名單 |
  | `clock_drift` | 時鐘誤差達 60 秒 |
  | `records_pending` | 卡機筆數多於已保存筆數（提醒） |
  | `unmapped` | 名單上的帳號在該卡機沒有對照，分為其他卡機已對照、同名員工、近 60 天有打卡、閒置 |
  | `unattributed` | 近 60 天的打卡來自不在名單也沒有對照的帳號（提醒） |
  | `no_account` | 在職、需打卡的員工在啟用中的卡機都沒有對照 |
  | `missing_on_device` | 未離職員工的對照帳號不在已同步卡機的名單上 |
  | `split_accounts` | 未離職員工各卡機的帳號不同，或只在部分卡機有對照 |
  | `names_differ` | 同一帳號在各卡機的姓名不同 |
  | `name_mismatch` | 卡機姓名與對照員工不同；未填或無法顯示時為提醒 |
  | `before_hire` | 到職 90 天內的員工在到職日（台北日期）前已有打卡；到職後沒有打卡時須處理，否則為提醒 |
  | `resigned_listed` | 離職員工的對照帳號仍在名單上 |
  | `after_resign` | 近 60 天有離職日之後的打卡 |

- `hr.admin_punch_roster_check(bytea)`：`SECURITY DEFINER`，依實際登入判斷，未登入回傳 401，不是系統管理者回傳 403，其餘回傳上一個函式的結果。只授權 `hr_web_pilot` 執行，另兩個函式不開放給網頁角色。

現有的 `uq_raw_punch`、`ix_raw_punch_user_time`、`uq_punch_device_user` 與 `uq_employee_device_mapping_account` 索引已足夠，不另建索引。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-punch-roster-check.sql`：刪除三個函式並刪除 journal 列。沒有資料需要還原。

## 我的打卡紀錄

`20261209210000_add_my_attendance` migration 新增兩個唯讀函式，每次查詢時由已生效班表與原始打卡即時計算出勤，不另存結果。函式都是 `STABLE`，PostgreSQL 不允許其中寫入；不新增或修改資料表、欄位、索引、限制條件、檢視表與觸發器，也不新增、回填、修正或刪除資料。之後的補打卡與請假核准後，加入同一個計算。

- `hr.attendance_shifts(integer, date, date)`：一位員工在起迄日（台北日期）內，每個有已生效班表或打卡的日子。判定規則如下：
  - 每天的班次取最新生效版本的班表日，從第一段開始到最後一段結束。多段之間相隔不到 3 小時不必打卡；相隔 3 小時以上（`hr.shift_breaks`，2026-12-22 起的班次）時，前段下班與後段上班也要判定，列在班次的 `breaks`，相隔期間的打卡以中點歸給較近的一段。已核准的加班填滿的休息不判定（`hr.punched_breaks`）。
  - 班次開始前 2 小時到結束後 4 小時內的打卡屬於該班。相鄰兩班的範圍重疊時（相距不到 6 小時），重疊段的打卡歸給結束或開始時間較近的班次，同一筆打卡最多屬於一班。兩台卡機的打卡一起比對，卡機與 `punch_state` 不影響判定。
  - 時間以分鐘比較，不計秒數，容許 0 分鐘。最早一筆是上班卡，晚於開始時間為遲到；最晚一筆是下班卡，早於結束時間為早退。全部打卡都在開始時間或之前時只有上班卡，都在結束時間或之後時只有下班卡。只有一筆且落在班次中間時，早於班次的一半（第一段開始到最後一段結束的中點）為上班卡，其餘為下班卡，另一端判缺卡。其餘打卡列為其他打卡。
  - 班次結束 30 分鐘前仍進行中：下班卡須在結束時間或之後，沒有打卡的一端為尚未打卡。結束 30 分鐘後判定缺卡，之後 4 小時內打的下班卡仍會計入；員工帳號所在的啟用中卡機若在結束 30 分鐘後還沒回報，缺少的一端顯示同步中；沒有打卡帳號時不判定缺卡。
  - 跨午夜的班次與其打卡歸在班表上的日期。範圍前後一天的班次仍保有自己的打卡，不列入範圍內的日子。
  - 免打卡的員工只列班表與打卡，不判定。到職日前與離職日後的日子不列出。
- `hr.my_attendance(bytea, date)`：`SECURITY DEFINER`，依實際登入判斷。未登入回傳 401，月份不是 2000-01 以後到本月的月初時回傳 400；其餘回傳本人該月到今天為止的出勤，以及最早可查的月份（第一筆打卡或已生效班表，不早於到職日）。只授權 `hr_web_pilot` 執行，`attendance_shifts` 不開放給網頁角色。

現有的 `uq_raw_punch` 與 `ix_roster_day_employee_date` 索引已足夠，不另建索引。

回復時先切回不含此功能的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-my-attendance.sql`：刪除兩個函式並刪除 journal 列。沒有資料需要還原。

`20261210100000_show_future_roster_in_my_attendance` 改寫 `hr.my_attendance`，供出勤月曆使用：回傳整個月，今天以後的日子只列已生效班表（`attendance_shifts` 判為尚未開始，不列打卡也不判定），可查的月份延伸到本人已生效班表的最後一個月（至少到本月），並回傳 `lastMonth`。參數、擁有者與權限不變，`attendance_shifts` 不變，不寫入資料。回復時先切回不含月曆的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-my-attendance-future-roster.sql`：換回原本的函式內容並刪除 journal 列。

`20261210130000_follow_identity_switch_in_my_attendance` 讓我的打卡紀錄跟隨身分切換。新增 `hr.attendance_month(integer, date)`，計算一位員工某月的出勤與可查月份（月份超出範圍回傳 400），不開放給任何網頁角色；`hr.my_attendance` 確認登入者後改呼叫它，結果、參數、擁有者與權限不變。`hr.admin_identity_switch_request` 新增唯讀的 `attendance` 動作：須為系統管理者且有作用中的切換，才回傳驗收對象該月的出勤；月份不是 `YYYY-MM` 時回傳 422，其餘檢查與其他切換讀取相同，不寫入 `admin_identity_switch_action`。雲端的 `admin_identity_switch_web` 不變。不新增資料表，不寫入資料。回復時先切回不跟隨切換的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-my-attendance-identity-switch.sql`：換回兩個函式原本的內容、刪除 `attendance_month` 並刪除 journal 列。

`20261210160000_judge_attendance_by_confirmed_windows` 依 2026-12-10 確認的判定方式改寫 `hr.attendance_shifts`：打卡範圍延長到結束後 4 小時，相鄰兩班範圍重疊時歸給較近的班次；結束 30 分鐘後判定缺卡與同步中；班次中間的單筆打卡依班次的一半判為上班卡或下班卡，不再回傳 `review`。參數、擁有者與權限不變，不寫入資料。回復時先切回仍顯示待查的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-attendance-windows.sql`：換回原本的函式內容並刪除 journal 列。

## 單位出勤

`20261223130000_add_unit_attendance` migration 讓主管查看所轄同仁的出勤。只新增一筆功能設定，不寫入、回填或刪除其他業務資料；出勤沿用 `hr.attendance_shifts` 與 `hr.attendance_month` 即時計算，不另存結果。

- `hr.access_feature`：預設對象的限制條件加 `unit`（單位主管），新增功能 `unit_attendance`，預設開放院級、部級、單位主管與系統管理者。
- `hr.unit_attendance_scope(員工)`：可查看的單位。系統管理者為全院；其他人為有效主管指派的單位，個別指定的人為本人所屬單位，各含所有下層單位。
- `hr.unit_attendance(員工, 要求)`：`access` 回傳能否使用；`day`、`month` 回傳範圍內在職與留職停薪的人及其出勤；`person` 回傳一位同仁的整個月。沒有使用權回傳 403，範圍外的單位或同仁回傳 404，日期不合法回傳 400。不回傳請假說明與補申請原因。
- `hr.my_unit_attendance(登入雜湊, 要求)`：`SECURITY DEFINER`，依實際登入判斷，未登入回傳 401。
- `hr.admin_identity_switch_request` 新增唯讀動作 `unitAttendance`：依驗收對象的使用權與範圍查詢，其他動作不變。
- 權限：三個新函式撤銷 PUBLIC 與各服務角色的權限，再只授予 `hr_web_pilot` `hr.my_unit_attendance` 的 EXECUTE。

資料庫測試在 `database/tests/test_unit_attendance.py`，使用合成資料。部署時先套用資料庫再更新網頁；舊網頁不受影響。回復時先切回不含單位出勤的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-unit-attendance.sql`：還原身分切換函式與限制條件，刪除三個新函式、功能設定與 journal 列。該功能已有個別指定紀錄（含已移除的）時會停止執行，需先決定如何處理這些紀錄。

## 月報與月結

`20261231090000_add_login_idle_timeout` migration 讓登入在 30 分鐘沒有聯繫後失效。`hr.line_login_session` 新增 `last_contact_at`，既有登入從套用時起算；`hr.line_login_identity` 加上閒置條件，所有功能與身分切換一併生效；新增 `hr.login_contact`（更新聯繫時間）與 `hr.login_time_left`（查詢剩餘秒數，不更新），只授權 `hr_web_pilot`。不新增資料表、索引、檢視表或觸發器。

資料庫測試在 `database/tests/test_login_idle_timeout.py`，使用合成資料。先套用資料庫，並在 30 分鐘內部署網頁：舊網頁不會更新聯繫時間，使用中的同仁會在 30 分鐘後被登出。回復時先切回舊網頁，再以 `psql -1` 執行 `database/tools/rollback-login-idle-timeout.sql`。

`20261230090000_add_monthly_report` migration 提供每月班別統計。只新增一筆功能設定與兩個唯讀函式，不新增資料表、欄位、索引、限制條件、檢視表或觸發器，也不修改既有資料。計算規則見[開發需求](../docs/development-requirements.md#36-每月報表與異常管理)。

- `hr.access_feature`：新增功能 `monthly_report`，預設開放院級與系統管理者，可個別指定。
- `hr.monthly_report(員工, 要求)`：`access` 回傳能否使用；`shifts` 依 `month` 與選填的 `unitId` 回傳各單位同仁的班別、時段與日期，以及休假、特休、補休、請假與未排的日期。沒有使用權回傳 403，單位不存在回傳 404，月份不合法或超出範圍回傳 400。月份範圍為有已生效班表的月份與本月。
- `hr.my_monthly_report(登入雜湊, 要求)`：`SECURITY DEFINER`，依實際登入判斷，未登入回傳 401。
- 權限：兩個新函式撤銷 PUBLIC 與各服務角色的權限，再只授予 `hr_web_pilot` `hr.my_monthly_report` 的 EXECUTE。

資料庫測試在 `database/tests/test_monthly_report.py`，使用合成資料。部署時先套用資料庫再更新網頁；舊網頁不受影響。回復時先切回不含月報與月結的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-monthly-report.sql`。該功能已有個別指定紀錄（含已移除的）時會停止執行，需先決定如何處理這些紀錄。

`20270101090000_add_monthly_report_charts` migration 提供統計圖表的資料。新增一個唯讀函式、更新一個既有函式與一筆功能說明，不新增資料表、欄位、索引、限制條件、檢視表或觸發器，也不修改人事、班表與出勤資料。

- `hr.monthly_report_people(月份)`：回傳每位同仁當月的班表工時、請假時數、遲到次數與分鐘、認列加班時數，以及截至今天的特休與補休剩餘時數，一律以分鐘計。只供 `hr.monthly_report` 使用，撤銷 PUBLIC 與各服務角色的權限。
- `hr.monthly_report`：新增 `chart` 檢視，回傳全院資料，`unitId` 只檢查單位是否存在。原有的 `access` 與 `shifts` 結果不變。
- `hr.access_feature`：`monthly_report` 的說明改為「查看全院同仁每月的班別統計與圖表，並匯出班別統計」。

測試同在 `database/tests/test_monthly_report.py`。部署時先套用資料庫再更新網頁；舊網頁不受影響。回復時先切回不含統計圖表的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-monthly-report-charts.sql`，且須早於 `rollback-monthly-report.sql`。

## 補打卡

`20261210220000_add_punch_corrections` migration 新增共用簽核案件與補打卡，不修改既有資料表的結構與資料，也不寫入任何資料。

- 資料表（皆啟用 RLS）：
  - `hr.approval_case`：共用簽核案件。類型目前只有 `punch_correction`，記錄申請人、起算單位、實際送出人、發起身分、狀態（`submitted`、`approved`、`returned`、`rejected`、`withdrawn`）、送出與結案時間、待處理原因、前案（`previous_case_id` 唯一，退回後重新送出）與身分切換紀錄。狀態與結案時間須一致。
  - `hr.approval_case_step`：案件關卡，限制條件與班表關卡相同。
  - `hr.approval_case_event`：處理紀錄，原因最多 500 字，含實際操作者與身分切換。
  - `hr.punch_correction`：補打卡內容，含班表日期、送出當時的班次與判定快照、上班與下班的補打卡時間、原因（1–200 字）。至少一端、上班早於下班、時間落在班次範圍。
- 索引：案件依申請人與送出時間、關卡依簽核人、紀錄依案件與操作者、補打卡依員工與日期。
- 內部函式（不開放給網頁角色）：
  - `hr.approval_personal_route`、`hr.approval_case_open`：判定個人申請的發起身分與路徑（沿用 `hr.approval_resolve_route`），開立案件並保存關卡。
  - `hr.approval_case_review`、`hr.approval_case_needs_hospital_action`、`hr.approval_case_view`：取回、核准、退回、駁回、院級動作與合併簽核、生效與知會，以及依查看範圍組成案件明細。
  - `hr.punch_correction_state`、`hr.punch_correction_detail`、`hr.punch_correction_request`、`hr.punch_correction_card`：申請人的月份清單、路徑預覽、送出、取回與明細，以及「主管簽核」的案件卡片。送出以 `pg_advisory_xact_lock(7101, 員工)` 依員工排隊，檢查同一端點唯一。
  - `hr.approval_case_request`：「主管簽核」補打卡分頁的待簽、知會（最近 30 天）、最近處理（最近 30 天）、案件明細與簽核動作。
- 網頁入口：`hr.my_punch_corrections(bytea, jsonb)` 與 `hr.my_approval_cases(bytea, jsonb)`，`SECURITY DEFINER`，依實際登入判斷員工，未登入回傳 401。只授權 `hr_web_pilot` 執行。
- 取代的函式：
  - `hr.attendance_shifts`：納入已核准的補打卡，該端以補打卡時間判定並回傳 `corrected` 與原打卡 `punchedAt`，原本判為該端的打卡改列其他打卡；簽核中的申請回傳 `pendingCaseId`，不改變判定。
  - `hr.admin_identity_switch_request`：加入補打卡與補打卡簽核的讀取與寫入，以驗收對象執行並記錄切換。
  - `hr.roster_review_access`：原條件，加上有待簽的補打卡關卡或已送達的知會，首頁才顯示「主管簽核」。
- 權限：四張表與上述函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再授予 `hr_web_pilot` 兩個入口的 EXECUTE。

資料庫測試為 `database/tests/test_punch_corrections.py`，使用合成資料。

回復時先切回不含補打卡的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-punch-corrections.sql`：依序重建 `attendance_shifts`（`20261210160000`）、`admin_identity_switch_request`（`20261210130000`）與 `roster_review_access` 的原函式，刪除新函式與四張資料表，並刪除 journal 列。資料表內的申請會一併刪除，需要保存時先匯出。

## 加班申請

`20261224100000_add_overtime_requests` migration 新增加班申請、加班的補打卡與依打卡認列。除 journal 列外不寫入任何資料，也不修改 `hr.punch_correction` 與 `hr.employee_month_minutes`；`CREATE OR REPLACE` 保留函式的擁有者與權限。規則見[開發規範 §3.3](../docs/development-requirements.md#33-臨時調班與請假)與[設計文件](../docs/superpowers/specs/2026-12-23-overtime-design.md)。

- 限制條件：`hr.approval_case` 的案件類型與 `hr.email_notification` 的種類各加 `overtime`、`overtime_correction`。
- 資料表（皆啟用 RLS，擁有者 `hr`，不授權給其他角色）：
  - `hr.overtime_request`：歸屬日、起迄（5 分鐘的倍數，不超過 24 小時）、`compensation`（`comp_leave` 補休、`pay` 加班費）、原因（1–200 字）與送出當時的快照。索引 `ix_overtime_request_employee`。
  - `hr.overtime_correction`：所屬加班案件、補打卡的上下班時間（至少一端、精確到分鐘）、原因與送出當時的認列快照。索引 `ix_overtime_correction_overtime`。
- 新增的內部函式：
  - `hr.overtime_start_date`：啟用日，已由 `20261224180000_drop_overtime_start_date` 刪除。
  - `hr.overtime_work_date`、`hr.overtime_results`、`hr.overtime_usage`、`hr.overtime_quote`：歸屬日、認列結果、當日與本月累計，以及送出前的試算。認列每次即時計算，不另存結果。
  - `hr.overtime_request_request`、`hr.overtime_card`、`hr.overtime_detail`：月份清單、試算、路徑、送出、取回，以及簽核卡片與明細。送出以員工的交易鎖排隊。
  - `hr.overtime_correction_request`、`hr.overtime_correction_card`、`hr.overtime_correction_detail`：加班補打卡的送出、卡片與明細。
- 網頁入口：`hr.my_overtime_requests(登入雜湊, 要求)`，`SECURITY DEFINER`，依實際登入判斷員工，未登入回傳 401。只授權 `hr_web_pilot` 執行。
- 取代的函式：`hr.approval_case_request`、`hr.punch_correction_request`、`hr.attendance_month`、`hr.home_attention_items`、`hr.my_attention_items`、`hr.email_due_items`、`hr.admin_identity_switch_request`，只加入加班的部分。
- `hr.attendance_shifts`：與班次相隔不到 3 小時的已核准加班併入該班，打卡範圍改為整段出勤開始前 2 小時到結束後 4 小時，下班卡在加班結束 30 分鐘後才判定。併入的規則與 `hr.overtime_results` 相同；沒有相連加班的班次判定不變。
- 權限：兩張表與新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再授予上述入口的 EXECUTE。

資料庫測試為 `database/tests/test_overtime.py`，使用合成資料。

套用順序：須在 `20261223130000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境 8 個被取代函式的內容與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁；舊網頁不受影響。

網頁回復的限制：已有任何一件加班或加班補打卡時，不要切回 `a824804` 以前的網頁部署，改以新版修正。舊網頁不認得這兩種案件：

- 寄出的通知信沒有加班的內容，資料庫仍記為已通知，之後不會再寄。
- 只要清單中有加班補打卡，主管簽核的「補打卡」分頁就無法開啟。

切回前先以唯讀查詢確認筆數為 0：

```sql
SELECT case_type, status, count(*) FROM hr.approval_case WHERE case_type IN ('overtime', 'overtime_correction') GROUP BY 1, 2;
```

回復順序：確認沒有加班案件後，先切回不含加班的網頁部署，再執行 `database/tools/rollback-data-initialization.sql`（新的初始化函式會清除加班的資料表，不能留著）、`database/tools/rollback-overtime-start-date.sql` 與 `database/tools/rollback-filled-breaks.sql`（見下兩節），最後以 `psql -1` 執行 `database/tools/rollback-overtime.sql`：還原 8 個函式與兩個限制條件，刪除新函式、兩張資料表與 journal 列。已有加班或加班補打卡案件，或相關通知紀錄時會停止執行，需先決定如何處理這些紀錄。

### 兩段班中間的加班

`20261224170000_join_shift_parts_around_overtime` migration 讓填滿兩段班之間的加班把前後兩段連成一段出勤。不改資料表，除 journal 列外不寫入資料。

- 新增 `hr.punched_breaks`：從 `hr.shift_breaks` 找出的休息中，留下扣掉已核准加班後仍有一段空檔超過 30 分鐘的，只有這些要打卡。不開放網頁角色執行。門檻要改時以新的 migration 更新這個函式。
- 取代 `hr.attendance_shifts` 與 `hr.overtime_results`，各改一處，由 `hr.shift_breaks` 改用 `hr.punched_breaks`。中間沒有已核准加班的班次判定不變。

套用順序：須在 `20261224160000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境兩個被取代函式的內容與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁的說明文字。新舊網頁都能使用。

回復：以 `psql -1` 執行 `database/tools/rollback-filled-breaks.sql`，還原兩個函式，刪除 `hr.punched_breaks` 與 journal 列。已填滿的休息會恢復為要打卡，該件加班在補打卡前認列為 0。

### 取消加班啟用日

`20261224180000_drop_overtime_start_date` migration 移除加班啟用日，補申請只受 7 天期限限制。不改資料表，除 journal 列外不寫入資料。

- 刪除 `hr.overtime_start_date`。
- 取代 `hr.overtime_quote`、`hr.overtime_request_request`、`hr.overtime_detail`、`hr.attendance_month` 與 `hr.home_attention_items`，只移除啟用日的判斷，月份資料不再回傳 `startDate` 與 `overtimeFrom`。

套用順序：須在 `20261224170000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境 5 個被取代函式的內容與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。新舊網頁都能使用。

回復：以 `psql -1` 執行 `database/tools/rollback-overtime-start-date.sql`，還原 5 個函式與啟用日（2026-12-23），刪除 journal 列。已送出的加班不受影響。

### 使用補休

`20261226100000_use_comp_leave` migration 開放使用加班累積的補休：請假、班表預排與起始餘額。除 `CL` 班別與 journal 列外不寫入資料；規則見[開發規範 §3.3](../docs/development-requirements.md#33-臨時調班與請假)。

- `hr.comp_leave_opening`：每位員工一列的補休起始餘額（分鐘，0 以上且為 5 的倍數）、是否為測試值、設定時間與設定人，啟用 RLS。沒有資料時以 0 起算。
- `hr.roster_shift_type`：新增休假類型 `CL`「補休假」。`hr.leave_request` 的假別加 `compensatory`，不能請長假。
- `hr.roster_planned_leave(員工, 班別代碼, 起算時間)`：由 `hr.annual_leave_balance` 抽出的班表預排計算，特休與補休共用；特休的結果不變。
- `hr.comp_leave_balance(員工)`：即時計算餘額、簽核中、預排、可用、最近到期與已到期未休，加班認列取自 `hr.overtime_results`，不另存結果。
- `hr.employee_comp_leave_save(登入雜湊, 內容)`：設定補休起始餘額並記入異動紀錄，檢查順序與特休相同，只授予 `hr_web_pilot`；其他新函式與資料表不開放網頁角色直接使用。
- 取代 11 個函式：`annual_leave_balance`、`leave_request_request`、`leave_request_detail`、`leave_cancel_detail`、`approval_case_request`、`roster_draft_save`、`roster_member_submit`、`roster_member_states`、`roster_swap_changes`、`employee_maintenance_record`、`admin_initialize_roster`。

測試值：`database/tools/seed-comp-leave-test-openings.sql`（`psql -1`）為每位在職與留職停薪、尚無起始餘額的員工寫入標示測試值的亂數。正式使用前先處理用測試值請的補休與排的補休假，再執行 `database/tools/remove-comp-leave-test-openings.sql`；只刪除測試值，人事已輸入的不變。

套用順序：須在 `20261225100000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試（`database/tests/test_comp_leave.py`），核對正式環境 11 個被取代函式與 migration 的基礎相同、每位員工的特休餘額套用前後相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。舊網頁可以使用新函式，但資料初始化須等網頁更新後才能執行。

回復：先切回不含補休的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-comp-leave.sql`。已有補休請假、排了補休假的班表，或人事輸入的起始餘額時會中止，不刪除任何資料。

### 全單位排班

`20261227090000_add_unit_roster_sheet` migration 讓承接單位送出的主管編排整張單位班表、重複送簽，並加入「預約休」。除 `RQ` 班別與 journal 列外不寫入資料；規則見[開發規範 §3.2](../docs/development-requirements.md#32-班表設定與生效)與[簽核流程](../docs/approval-workflow.md#月班表個人送出與單位簽核)。

- `hr.roster_unit_plan`：主管尚未送出的編輯，每單位每月最多一列，送出後刪除。`hr.roster_unit_order`：單位成員的排序，每單位一列。兩張表都啟用 RLS，不授權給其他角色。
- `hr.roster_shift_type`：新增休假類型 `RQ`「預約休」。
- 限制條件（只放寬）：`roster_member_submission` 的狀態加 `replaced`，`roster_member_submission_event` 與 `roster_approval_event` 的動作加 `replace`，`admin_identity_switch_action` 的動作加 `unitSave`、`unitSend`、`unitOrder`。被取代的單位班表版本為 `withdrawn`，以 `replace` 事件和取回區分。
- 新增 6 個函式：`roster_unit_sheet`、`roster_unit_sheet_days`、`roster_unit_sheet_check`、`roster_unit_sheet_save`、`roster_unit_sheet_send`、`roster_unit_order_save`。都由 `roster_approval_request` 呼叫，不開放網頁角色直接使用。
- 取代 17 個函式，名稱、參數與權限不變：`roster_approval_request`、`admin_identity_switch_request`、`admin_switch_write`、`roster_unit_submit`、`roster_unit_stage`、`roster_unit_review`、`roster_approval_review`、`roster_packet_return_member`、`roster_member_is_aggregated`、`roster_workspace_draft`、`roster_unit_view`、`roster_review_month`、`roster_approval_card`、`roster_planned_leave`、`roster_swap_changes`、`approval_updates`、`admin_initialize_roster`。

套用順序：須在 `20261226100000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試（`database/tests/test_unit_roster_sheet.py`），核對正式環境 17 個被取代函式與 migration 的基礎相同，套用前後的班表、送出、案件與每位員工的特休、補休餘額相同，再寫入 journal，最後推送網頁。舊網頁可以使用新函式，但資料初始化須等網頁更新後才能執行。

回復：先切回不含全單位排班的網頁部署，匯出 `roster_unit_plan` 與 `roster_unit_order`，再以 `psql -1` 執行 `database/tools/rollback-unit-roster-sheet.sql`。`replaced` 的送出改為 `withdrawn`，`replace` 事件改記為 `withdraw`；已有班表使用預約休時，`RQ` 只停用不刪除。

### 主管簽核月表

`20270105090000_show_unit_sheet_in_roster_review` migration 讓主管簽核以「全單位排班」的月表呈現班表。只取代 `hr.roster_review_month`，名稱、參數與權限不變；不改資料表、欄位、索引、限制條件與觸發器，除 journal 列外不寫入資料。

- `people` 的每人多 `annualLeave` 與 `compLeave`（是否設定起始餘額、扣除其他月份預排後可用的分鐘），和 `hr.roster_unit_sheet` 的算法相同。
- `before`：前一月最後一天已生效的班，用來計算 1 日凌晨的大夜人數。
- `leaveDays`：值班當天整班請假時，值班待改派或已由代班人承接。

套用順序：須在 `20270104090000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試（`database/tests/test_unit_roster_sheet.py`、`test_on_duty_shifts.py`），核對正式環境的函式與 migration 的基礎相同，再寫入 journal，最後推送網頁。舊網頁可以使用新函式。

回復：先切回以月曆呈現的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-roster-review-sheet.sql`，還原函式並刪除 journal 列，不影響資料。

### 自動排班

`20261229090000_add_auto_roster` migration 保存單位的自動排班設定與每次的草稿。計算在網站主機執行，資料庫只負責讀取、權限與保存。除開放「呼吸照護組」的 1 列與 journal 列外不寫入資料，不改動班表；規則見[開發規範 §3.2](../docs/development-requirements.md#32-班表設定與生效)。

- `hr.roster_auto_setting`：每單位一列，第一次儲存設定時新增，`revision` 避免互相覆蓋設定。`hr.roster_auto_run`：每次執行一列，保存當時的設定、偏好數值、休假天數、已排、排入、人力不足處與計算時間。兩張表都啟用 RLS，不授權給其他角色。
- 限制條件（只放寬）：`admin_identity_switch_action` 的動作加 `autoSetting`、`autoRun`。
- 新增 3 個函式：`roster_auto_read`、`roster_auto_setting_save`、`roster_auto_run_save`。只有可送出該單位班表的人能使用，由 `roster_approval_request` 呼叫，不開放網頁角色直接使用。
- 取代 3 個函式，名稱、參數與權限不變：`roster_approval_request`、`admin_identity_switch_request`、`admin_initialize_roster`。

`20270102090000_open_auto_roster_to_all_units` migration 取消逐單位開放：刪除 `roster_auto_setting.is_open`，並取代 `roster_auto_read`、`roster_auto_setting_save`、`roster_auto_run_save`，名稱、參數與權限不變。不改動班表、設定與草稿。先更新資料庫，再推送網頁；舊網頁可以使用新函式。回復：先切回先前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-open-auto-roster.sql`，恢復為只開放呼吸照護組，已儲存的設定與草稿保留。

套用順序：須在 `20261227090000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試（`database/tests/test_auto_roster.py`），核對正式環境 3 個被取代函式與 migration 的基礎相同，套用前後的班表、送出與案件筆數相同，再寫入 journal，最後推送網頁。舊網頁可以使用新函式，但資料初始化須等網頁更新後才能執行。

回復：先切回不含自動排班的網頁部署，匯出 `roster_auto_setting` 與 `roster_auto_run`，再以 `psql -1` 執行 `database/tools/rollback-auto-roster.sql`。已儲存或送出的班表不受影響。

## LINE 即時通知

`20270113090000_add_line_notifications` migration 新增 LINE 通知的紀錄與認領。待通知的事項沿用 `hr.email_due_items()`，Email 的資料表與函式不變。除 journal 列外不寫入資料；規則見[設計文件](../docs/superpowers/specs/2026-12-29-line-notifications-design.md)。

- 新增資料表 `hr.line_run`（有事項或失敗的檢查）、`hr.line_message`（每人一則訊息，不存 LINE ID）、`hr.line_notification`（每人每件事項的狀態與次數），啟用 RLS，網站與 API 角色沒有直接權限。
- 新增函式 `hr.line_dispatch_begin(來源, 可收到的員工帳號, 整次失敗原因)`、`hr.line_dispatch_finish(檢查, 結果)`、`hr.line_test_recipient(登入雜湊)`，只授權 `hr_web_pilot`。員工帳號為 NULL 時是全院，空陣列時沒有人。認領使用交易鎖 (8294, 1)。
- 更換 `hr.admin_initialize_roster`，清除範圍加入上述 3 張表。
- Vercel Production 環境變數：`LINE_MESSAGING_ACCESS_TOKEN`（敏感）與 `LINE_NOTIFY_RECIPIENTS`（員工帳號以逗號分隔，`all` 為全院）。任一個沒有設定就不發送，也不連資料庫。

套用順序：須在 `20270112090000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試（`database/tests/test_line_notifications.py`、`test_data_initialization.py`），核對正式環境被取代函式與 migration 的基礎相同，再寫入 journal，最後推送網頁。舊網頁不受影響，但資料初始化須等網頁更新後才能執行。

回復：先移除 `LINE_NOTIFY_RECIPIENTS` 並重新部署，再切回先前的網頁部署，以 `psql -1` 執行 `database/tools/rollback-line-notifications.sql`。只會失去 LINE 發送紀錄。

## 資料初始化

`20261224160000_initialize_requests_and_emails` migration 更換 `hr.admin_initialize_roster(登入雜湊, 預期筆數)`，清除範圍由班表與班表簽核的 10 張表擴充為 25 張；`20261226100000` 再加入補休起始餘額，`20261227090000` 再加入全單位排班尚未送出的編輯，`20261229090000` 再加入自動排班的草稿，`20270113090000` 再加入 LINE 通知紀錄，共 31 張。成員排序與自動排班的單位設定保留。名稱、參數、擁有者與權限不變（只授權 `hr_web_pilot`），不改資料表，套用時除 journal 列外不寫入資料。

- 整張清空：
  - 班表與班表簽核：`roster_version`、`roster_day`、`roster_shift_segment`、`roster_member_submission`、`roster_member_submission_event`、`roster_approval_case`、`roster_approval_case_member`、`roster_approval_step`、`roster_approval_event`、`roster_approval_dependency`、`roster_unit_plan`、`roster_auto_run`。
  - 申請：`punch_correction`、`punch_correction_break`、`leave_request`、`leave_substitute`、`leave_cancellation`、`shift_swap`、`overtime_request`、`overtime_correction`。
  - 特休與補休起始餘額：`annual_leave_opening`、`comp_leave_opening`。每位被清除的員工在 `employee_change_event` 記入「特休起始餘額」「補休起始餘額」改為未設定，備註「資料初始化」。
- 部分清除：
  - `approval_case`、`approval_case_step`、`approval_case_event`：刪除個人資料異動（`profile_change`）以外的案件。
  - `email_run`、`email_message`、`email_notification` 與 `line_run`、`line_message`、`line_notification`：全部刪除，只留仍待簽的個人資料異動的通知及其信件、訊息與檢查，避免重複通知。
- 其餘 35 張表保留。序號不重設，新案件不會沿用舊編號。
- 不帶預期筆數時只回傳各表將清除的筆數。帶預期筆數時先取得班表、發信與 LINE 通知的交易鎖並鎖定這 31 張表，再核對授權與筆數；筆數不符或有信件或 LINE 訊息在 30 分鐘內開始傳送而尚無結果時回傳 409，不清除任何資料。

新增資料表時，須決定初始化要清除或保留：清除者加入函式與 `web/lib/data-initialization.ts`，保留者加入 `database/tests/test_data_initialization.py` 的 `KEPT`，否則測試失敗。

套用順序：須在 `20261224100000` 之後。先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。函式與網頁的版本不同時，頁面會拒絕執行，不會清除資料。

回復：以 `psql -1` 執行 `database/tools/rollback-data-initialization.sql` 還原函式並刪除 journal 列，同時切回先前的網頁部署。已清除的資料只能從備份還原。

## 我的資料

`20261210230000_add_my_profile` migration 新增唯讀入口 `hr.my_profile(登入雜湊)`，`SECURITY DEFINER`，依實際登入判斷員工（不隨系統管理者的身分切換），在職與留職停薪可用，未登入回傳 401。回傳 `{ today, profile }`：取自 `hr.employee_maintenance_record` 的本人資料，只保留員編、姓名、性別、出生日期、單位路徑、職稱、職務、聘用類別、人事狀態、到職日、聯絡資料、大頭照、現任與預定的主管職（單位路徑、角色、起迄）、學歷與證照。身分證號只回傳前三碼與末兩碼，中間以 `*****` 遮蔽；不含員工、單位與職稱等代碼，也不含備註、異動紀錄與打卡帳號。不改資料表、欄位、索引、限制或觸發器，也不寫入資料。函式撤銷 PUBLIC 與各應用角色的權限，只授予 `hr_web_pilot` EXECUTE。

資料庫測試為 `database/tests/test_my_profile.py`，使用合成資料。回復時先切回不含「我的資料」的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-my-profile.sql`，刪除函式與 journal 列，不會變動任何資料。

### 個人資料申請

`20261211090000_add_profile_changes` migration 讓員工在「我的資料」申請修改聯絡方式、學歷與證照，核准後才寫入員工資料。除 journal 列外不寫入任何資料。

- 限制條件：`hr.approval_case` 的 `approval_case_case_type_check` 改為允許 `punch_correction` 與 `profile_change`。
- 資料表 `hr.profile_change`（啟用 RLS）：每件申請一列，記錄案件、員工、項目（`contact`、`education`、`licenses`）、送出當時的資料與申請的資料（聯絡方式為 JSON 物件，學歷與證照為陣列）、申請說明（1–200 字）與寫入員工資料的時間。索引 `ix_profile_change_employee` 依員工、項目與案件。
- 內部函式（不開放給網頁角色）：
  - `hr.profile_change_section`、`hr.profile_change_canonical`、`hr.profile_change_clean`：讀出員工的一項資料、忽略順序比較，以及依「員工資料維護」的規則清理與檢查申請內容（電子郵件不得與他人重複、證照種類須啟用）。
  - `hr.profile_change_route`：審核人為申請人所屬部（院級下第一層單位）的主管或代理主管；該部沒有主管、申請人直屬院級或本人就是該部主管時改由院級，院級主管本人的申請由本人審核。
  - `hr.profile_change_state`：「我的資料」各項最新的申請（審核中、已退回，以及核准或駁回後 14 天內）、可選的證照種類與送出時的審核人。
  - `hr.profile_change_request`：送出（同一員工以 `pg_advisory_xact_lock(7102, 員工)` 排隊，同一項同時只能一件審核中，退回後重新送出連結前案）與取回。院級主管本人的申請送出即核准並寫入。
  - `hr.profile_change_apply`：核准時以申請人為異動操作者寫入該項並更新 `updated_at`；送出後該項已被改過、電子郵件已由他人使用或資料重複時拒絕核准。
  - `hr.profile_change_card`、`hr.profile_change_detail`：「主管簽核」的案件卡片與明細。
- 網頁入口：`hr.my_profile_change(bytea, jsonb)`，`SECURITY DEFINER`，依實際登入判斷員工（不隨身分切換），未登入回傳 401。
- 取代的函式：
  - `hr.my_profile`：原回傳內容，加上 `requests`、`licenseTypes` 與 `reviewer`。
  - `hr.approval_case_request`：待簽清單依類型讀取，案件明細與簽核動作依案件類型分派；個人資料核准時在同一筆交易寫入，寫入失敗則不核准。補打卡的行為不變。
- 權限：新表與新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再只授予 `hr_web_pilot` `hr.my_profile_change` 的 EXECUTE。

資料庫測試為 `database/tests/test_profile_changes.py`，使用合成資料。回復時先切回不含個人資料申請的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-profile-changes.sql`：重建前一版的 `hr.my_profile` 與 `hr.approval_case_request`，刪除新函式、`hr.profile_change` 與個人資料案件（含關卡與處理紀錄），恢復類型限制，並刪除 journal 列。已核准寫入員工資料的修改不會還原，需要保存申請紀錄時先匯出。

## 首頁排序

`20261211140000_add_home_layout` migration 讓員工調整工作台首頁「個人服務」「管理服務」的卡片順序並自動儲存。除 journal 列外不寫入任何資料。

- 資料表 `hr.home_layout`（啟用 RLS）：每位員工每區一列，主鍵為 (`employee_id`, `section`)。`section` 限 `personal`、`management`，`slugs` 為功能代碼陣列（1–30 個，不含空值），另記 `updated_at`。員工列刪除時一併刪除。
- `hr.my_home_layout(登入雜湊)`：`STABLE`、`SECURITY DEFINER`，依實際登入判斷員工（不隨身分切換），回傳 `{ layout: { personal?, management? } }`，未登入回傳 401。
- `hr.my_home_layout_save(登入雜湊, 區塊, 代碼陣列)`：`SECURITY DEFINER`，只寫入登入者本人的順序。代碼須為 1–30 個不重複、各 64 字內、由小寫英數以 `/` 或 `-` 連接；格式不符回傳 422，未登入回傳 401。順序相同時不寫入。
- 網頁只用儲存的順序排列使用者可見的卡片：已不顯示的代碼略過，新開放的卡片排在該區最後。
- 權限：資料表與兩個函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再只授予 `hr_web_pilot` 兩個函式的 EXECUTE。

資料庫測試為 `database/tests/test_home_layout.py`，使用合成資料。回復時先切回不含首頁排序的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-home-layout.sql`：刪除兩個函式、`hr.home_layout` 與 journal 列。儲存的順序只是顯示偏好，需要保存時先匯出；回復後首頁回到預設順序。

## 首頁關注標籤

`20261218180000_add_home_attention_counts` migration 計算首頁「主管簽核」以外各卡片的關注標籤件數，並記錄員工上次開啟全院行事曆的時間。除 journal 列外不寫入任何資料；件數規則見 [開發規範 §2.4](../docs/development-requirements.md#24-行動優先與共用介面)。

- 資料表 `hr.home_feature_seen`（啟用 RLS）：每位員工每個功能一列，主鍵為 (`employee_id`, `feature`)，`feature` 目前只限 `calendar`，另記 `seen_at`。員工列刪除時一併刪除。
- `hr.home_attention_counts(個人員工, 登入員工, 截止日)`：內部函式，只讀取，回傳 `{ corrections?, leave?, roster?, profile?, calendar?, "admin/punch-roster"?, "admin/email-log"? }`。個人員工為空值時不算補打卡、請假/調班與我的班表；登入員工為空值時不算我的資料、全院行事曆與管理卡片；截止日不在 1–31 時不算我的班表。管理卡片只對系統管理者計算。
- `hr.my_home_attention(登入雜湊, 截止日, 含個人卡片)`：`STABLE`、`SECURITY DEFINER`，依實際登入計算，未登入回傳 401。有身分切換時網頁傳入「不含個人卡片」，改由身分切換計算。
- `hr.my_calendar_seen(登入雜湊)`：`SECURITY DEFINER`，把登入者本人的行事曆開啟時間更新為現在（時間只往後），未登入回傳 401。
- `hr.admin_identity_switch_request` 新增唯讀動作 `homeAttention`：依驗收對象計算補打卡、請假/調班與我的班表，其他動作不變。
- 權限：資料表與三個新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再只授予 `hr_web_pilot` `hr.my_home_attention` 與 `hr.my_calendar_seen` 的 EXECUTE。

資料庫測試為 `database/tests/test_home_attention.py`，使用合成資料。回復時先切回不含各卡片標籤的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-home-attention.sql`：移除身分切換的 `homeAttention` 動作、刪除三個函式、`hr.home_feature_seen` 與 journal 列。開啟時間只用來計算標籤，回復後不需保存。

`20261222230000_add_attention_items` migration 讓各功能頁列出標籤算到的每一件。除 journal 列外不寫入任何資料，件數規則不變。

- `hr.home_attention_items(個人員工, 登入員工, 截止日, 卡片)`：新增的內部函式，只讀取，回傳各卡片的清單（`corrections`、`leave`、`roster`、`profile`、`calendar`），指定卡片時只算該卡片。每筆含識別資料、日期與退回原因。
- `hr.home_attention_counts`：改為計算上述清單的筆數，管理卡片照舊。
- `hr.my_attention_items(登入雜湊, 截止日, 卡片)`：新增，`STABLE`、`SECURITY DEFINER`，依實際登入回傳單一卡片的 `{ items }`，未登入回傳 401，卡片不存在回傳 400。
- `hr.admin_identity_switch_request` 新增唯讀動作 `homeAttentionItems`：依驗收對象回傳補打卡、請假/調班或班表編輯的清單，其他動作不變。
- 權限：兩個新函式撤銷 PUBLIC 與各服務角色的權限，再只授予 `hr_web_pilot` `hr.my_attention_items` 的 EXECUTE。

部署時先套用資料庫再更新網頁；舊網頁不受影響。回復時先切回不含「待處理事項」的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-attention-items.sql`：還原兩個函式、刪除兩個新函式與 journal 列。回復 `20261218180000` 前須先執行此腳本。

`20261222233000_remove_roster_due_date` migration 移除班表截止日。除 journal 列外不寫入任何資料。

- 送出、單位送出與簽核的函式不再計算或回傳逾期，月份狀態不再回傳截止日；誰能送出與簽核流程不變。刪除 `hr.roster_approval_due`。
- `hr.home_attention_items`：下個月班表尚未送出時，從每月 19 日起列出。
- `roster_member_submission.is_late` 與 `roster_approval_case.is_late` 保留既有紀錄，新資料一律為預設值 `false`。
- 各函式保留截止日參數但不再使用。

部署時先更新不顯示截止日的網頁，再套用資料庫。回復時以 `psql -1` 執行 `database/tools/rollback-roster-due-date.sql`，並切回傳入截止日的網頁部署。

`20261223090000_plan_annual_leave_in_rosters` migration 讓班表可以預排特休並直接扣餘額。

- `hr.roster_shift_type`：新增休假類型 `AL`「特休假」，`R` 改名為「一般休假」，停用 `L`。已排的班次不變。
- `hr.annual_leave_balance`：已生效班表的特休每天扣 480 分鐘，本月起尚未生效的列為 `plannedMinutes`，並從可用時數扣除。
- `hr.roster_draft_save`、`hr.roster_member_submit`：檢查特休餘額，不足時不寫入。
- `hr.roster_member_states`：對可編輯者回傳 `annualLeave`，未設定起始餘額時 `set` 為 `false`。
- `hr.roster_unit_view`、`hr.roster_day_label`、`hr.roster_swap_changes`：同事的休假一律回傳「休假」，不分類型。

須在 `20261222233000` 之後套用，再更新網頁。測試為 `database/tests/test_roster_annual_leave.py`。回復時先切回不含預排特休的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-roster-annual-leave.sql`。

`20261225100000_notify_applicants_of_progress` migration 讓送簽者在首頁與電子郵件得知申請的簽核進度。不新增資料表、欄位、索引或觸發器，除 journal 列外不寫入資料；規則見 [開發規範 §2.4](../docs/development-requirements.md#24-行動優先與共用介面)。只計算 2026-12-23 20:40 之後的進度。

- 限制條件：`hr.home_feature_seen` 的 `feature` 除 `calendar` 外，加 `corrections`、`leave`、`overtime`、`roster`、`profile`、`approvals`；`hr.email_notification` 的種類加 `progress`。
- `hr.approval_updates(員工, 起算時間)`：新增的內部函式，只讀取，回傳每件申請由別人造成的最新進度；員工為空值時回傳所有人的。
- `hr.my_attention_seen(登入雜湊, 功能, 讀取時間)`：`SECURITY DEFINER`，把登入者本人開啟該頁的時間往後更新，不晚於現在；未登入回傳 401，其他功能名稱回傳 400。只授予 `hr_web_pilot`。
- `hr.home_attention_items`、`hr.home_attention_counts`：加入上次開啟後 30 天內的進度（`kind: update`）。單位班表的進度列在 `roster` 並標示 `page: approvals`，件數計入 `approvals`。
- `hr.email_due_items`、`hr.email_dispatch_begin`、`hr.admin_email_log`：加入最近 3 天的進度；沒有電子郵件的送簽者不列入未留電子郵件的人。
- `hr.admin_initialize_roster`：初始化時保留個人資料簽核結果的發信紀錄，不會重寄。

資料庫測試為 `database/tests/test_progress_notices.py`。先推送網頁再套用 migration：舊網頁不認得進度項目。回復時先執行 `database/tools/rollback-progress-notices.sql`（`psql -1`），再切回舊網頁：還原六個函式與兩個限制條件，刪除兩個新函式、行事曆以外的開啟時間、進度的通知紀錄與 journal 列，不影響申請與簽核資料。

## 組織架構

`20261211160000_add_org_chart` migration 讓所有在職員工查看全院組織架構與同仁分機，並登錄可匯出 Excel 的功能。不改資料表、欄位、索引、限制條件、檢視表或觸發器；除功能清單一列與 journal 列外不寫入資料。

- `hr.org_chart(登入雜湊)`：`STABLE`、`SECURITY DEFINER`，依實際登入判斷員工（不隨身分切換），在職與留職停薪可用，未登入回傳 401。回傳 `{ today, canExport, units, managers, people }`。
  - `units`：啟用中的單位，依樹狀順序（上層在前、同層依 `sort_order`），每筆 `id`、`parentId`、`name`、`depth`（院級為 0）。
  - `managers`：上述單位今日有效的主管指派（`head`、`deputy`、`acting`），只含在職與留職停薪的員工，依單位與 head、deputy、acting 排列。
  - `people`：在職與留職停薪的員工，每筆 `id`、`name`、`unitId`、`title`（職稱）、`duty`（職務）、`ext`（院內分機，去前後空白，空白回傳 null）、`onLeave`；依單位排列，所屬單位的主管在前（院級單位不提前，依職稱順序），其餘依職稱順序與員編。不含員編、身分證號、出生日期、手機、電子郵件與地址。
  - `canExport`：登入者可否使用「組織架構輸出」，依 `hr.access_feature_allowed`。
- 功能清單新增 `org_chart_export`（組織架構輸出）：預設開放 `executive`、`department` 與 `admin`，可個別指定，`sort_order` 30。
- 權限：函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再只授予 `hr_web_pilot` EXECUTE。

資料庫測試為 `database/tests/test_org_chart.py`，使用合成資料。回復時先切回不含組織架構的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-org-chart.sql`：刪除函式、功能清單列與 journal 列。若已有個別指定紀錄，腳本會停止，須先列出確認並刪除後再執行。

## 請假

`20261211200000_add_leave_requests` migration 在共用簽核案件加入請假，並新增特休起始餘額，不修改既有資料，也不寫入任何資料。

- 案件類型限制改為 `punch_correction`、`profile_change` 與 `leave`。
- 資料表（皆啟用 RLS）：
  - `hr.leave_request`：請假內容，以案件為主鍵，含員工、假別（`personal` 事假、`sick` 病假、`marriage` 婚假、`funeral` 喪假、`maternity` 產假、`official` 公假、`annual` 特休，另有 `20261222100000` 新增的 `prenatal` 產檢假、`injury` 公傷假、`parental` 育嬰假）、開始與結束（整分鐘，結束晚於開始）、時數（分鐘，大於 0）、送出當時受影響班次的快照、請假說明與補申請原因（各 1–200 字）。半小時一格在送出時檢查，班次本身不在格線上的上下班時間仍可使用。代班人欄位留給調班，目前必須為空。索引依員工與開始時間。
  - `hr.annual_leave_opening`：每位員工一列的特休起始餘額（分鐘，0 以上且為 30 的倍數）、設定時間與設定人。重新設定即重新起算。
- 內部函式（不開放給網頁角色）：
  - `hr.annual_leave_grants(員工, 起日, 迄日)`：起日之後到迄日的週年發放。到職滿 6 個月 3 天，滿 N 年依序為 7、10、14、14 天，5 至 9 年 15 天，10 年起每年加 1 天、最多 30 天，1 天以 480 分鐘計。日期以 `date + interval` 計算，沒有對應日期時落在月底；離職日之後與沒有到職日時不發放。
  - `hr.annual_leave_balance(員工)`：起始餘額加上設定日之後到今天的發放，減去設定後核准生效（`closed_at`）的特休；另回傳簽核中的特休、可再申請的時數、下次發放與到職日。沒有起始餘額時沒有餘額，不能請特休。
  - `hr.leave_quote(員工, 開始, 結束)`：請假與已生效上班班次（每天取最新生效版本，與我的打卡紀錄相同）各時段重疊的分鐘、是否涵蓋整班，以及請假期間沒有已生效班表的日期。班次歸屬開始的那天。
  - `hr.leave_request_request`、`hr.leave_request_detail`、`hr.leave_request_card`：申請人的月份清單、試算、路徑預覽、送出（含退回後重新送出）、取回與明細，以及「主管簽核」的案件卡片。送出以 `pg_advisory_xact_lock(7101, 員工)` 與補打卡共用排隊，檢查假別、半小時格線、7 天期限、補申請原因、已生效班表、時數至少 30 分鐘、同時段沒有簽核中或已核准的請假、整班請假的班次沒有補打卡申請，特休另檢查可用時數。
- 網頁入口：`hr.my_leave_requests(bytea, jsonb)` 與 `hr.employee_annual_leave_save(bytea, jsonb)`，`SECURITY DEFINER`，依實際登入判斷員工，未登入回傳 401。「主管簽核」沿用 `hr.my_approval_cases`。
  - `hr.employee_annual_leave_save`：「員工資料維護」設定特休起始餘額，依序檢查登入（401）、功能使用權（403）、請求格式（400）、資料範圍（404）、非系統管理者設定自己（403）、時數為 0 到 144000 分鐘且為 30 的倍數（422）與備註最多 200 字（422）。通過後寫入 `hr.annual_leave_opening`，並以 `hr.employee_change_add` 記為一筆異動，欄位 `annualLeaveOpening` 的前後值為「X 小時」（未設定過為空），有備註時一併記錄；不修改員工主檔。
- 取代的函式：
  - `hr.attendance_shifts`：每班另回傳 `leave`。`approved` 為已核准的分鐘、是否整班與假別，`pending` 為簽核中的案件，以及加上簽核中的請假是否涵蓋整班。已核准的請假從班次時段扣除後判定上下班，整班已核准的請假不判定，當天的打卡列為其他打卡。
  - `hr.punch_correction_state`、`hr.punch_correction_request`：整班請假（簽核中或已核准）的班次沒有可補打卡的一端，送出時回傳「這班已請假，不需補打卡。」。
  - `hr.approval_case_request`：加入請假的卡片、明細與核准。特休在最後一關核准後若使餘額為負，復原這次核准並回傳 409「特休餘額不足，請退回申請人。」，案件維持簽核中。
  - `hr.admin_identity_switch_request`：身分切換也開啟「請假/調班」，以驗收對象送出與取回並記錄切換。
  - `hr.employee_maintenance_record`：另回傳 `annualLeave`（`hr.annual_leave_balance`）。
- 權限：兩張表與八個新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，再只授予 `hr_web_pilot` 兩個入口的 EXECUTE。

資料庫測試為 `database/tests/test_leave_requests.py`，使用合成資料。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不呼叫新函式，不受影響。上線後由人事在「員工資料維護」補上缺少的到職日，並輸入每位員工的特休起始餘額。

回復時先切回不含「請假/調班」的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-requests.sql`：重建 `approval_case_request`（`20261211090000`）、`attendance_shifts`、`punch_correction_state`、`punch_correction_request`、`admin_identity_switch_request`（`20261210220000`）與 `employee_maintenance_record`（`20261209110000`）的原函式，刪除新函式與兩張資料表，刪除請假案件與其關卡、處理紀錄，恢復類型限制，並刪除 journal 列。請假申請與特休起始餘額會一併刪除，需要保存時先匯出；員工異動紀錄中的特休起始餘額紀錄保留。

## 調班與代班人

`20261216120000_add_shift_swaps` migration 在共用簽核案件加入調班，並讓請假可以指定代班人。核准後由資料庫產生新的生效班表；migration 本身不寫入、回填或刪除任何資料。

- 案件與關卡：
  - 案件類型限制加入 `shift_swap`。
  - 關卡動作加入 `confirm`，狀態加入 `confirmed`、`declined`。限制 `approval_case_step_confirm_check` 讓確認關一定是第 1 關、一定有承接人、只能是等待、同意或不同意，其他關卡不能用這兩個狀態。
  - 處理紀錄動作加入 `confirm`、`decline`。
- 資料表與欄位：
  - `hr.shift_swap`：調班內容，以案件為主鍵，含申請人與 X 日、對象與 Y 日、送出當時兩人兩天的班次快照（同一天時 2 筆，否則 4 筆）與調班說明（選填，1–200 字），對象不能是本人。索引依申請人與 X 日、對象與 Y 日；啟用 RLS，沒有任何政策。
  - `hr.leave_request` 拿掉「代班人必須為空」的限制，新增 `substitute_days`（送出當時兩人那天的快照）。限制代班人不是本人、代班人與快照同時有或同時沒有、有代班人時只涵蓋一個整班；部分索引依代班人。
  - `hr.roster_version.source_case_id`：由調班或代班核准寫入的版本指回案件，只能出現在已生效或已取代的版本；部分索引依來源案件。
- 新函式：
  - `hr.roster_effective_day`、`hr.roster_day_content`、`hr.roster_case_overlap`、`hr.roster_case_apply`：讀某人某天的已生效班次（與我的打卡紀錄相同，取所有單位中最後生效的版本），比對快照，檢查前後一天的時段重疊，以及在核准時對涉及的每個「單位＋月份」複製生效版本、套上變更、設為新的生效版本（舊版改為已取代）。涉及的人在該月有草稿或簽核中的班表時擋下，同單位其他人不影響。
  - `hr.shift_swap_plan`、`hr.substitute_plan`、`hr.roster_case_busy`、`hr.roster_case_changes`、`hr.roster_swap_changes`、`hr.roster_change_labels`、`hr.roster_day_label`：調班與代班的試算、檢查（同一人同一天只能在一件簽核中的調班或代班）與變更說明。
  - `hr.employee_month_spans`、`hr.employee_month_minutes`、`hr.case_month_hours`：「主管簽核」的當月工時。已生效班表的排定分鐘（跨月班次按實際時間分月）扣除已核准的請假，再算出核准前後與變動。
  - `hr.shift_swap_request`、`hr.shift_swap_detail`、`hr.shift_swap_card`：申請人的調班試算、送出（含退回後重新送出）、取回，對象的同意與不同意，明細與「主管簽核」的卡片。
- 取代的函式（既有的回傳與行為都保留）：
  - `hr.approval_case_open`：多一個確認人參數。
  - `hr.approval_case_review`：確認關的同意與不同意。不同意須填 1–500 字原因並結束案件；確認關等待時主管不能處理。
  - `hr.approval_case_view`、`hr.roster_review_access`：確認關等待時主管看不到案件，也不因此出現「主管簽核」入口；確認人看得到自己的案件。
  - `hr.approval_case_request`：加入調班卡片、明細與核准，兩者明細另回傳 `hours`（`hr.case_month_hours`，只給路徑上的主管）。最後一關核准時套用班表，失敗時復原這次核准並回傳 409 與原因，案件維持簽核中。
  - `hr.leave_request_request`、`hr.leave_request_detail`、`hr.leave_request_card`：代班人的試算、送出與明細，月份清單另回傳調班、待我確認與 `workDays`；代班人看不到假別、請假說明、補申請原因與特休餘額。
  - `hr.roster_workspace_draft`：已生效的日子另回傳 `source`（來源案件與調班或代班），班表頁據此標示。
  - `hr.admin_identity_switch_request`：身分切換也能找同仁與日期、試算、送出調班，以及以對象身分同意或不同意，並記錄切換。
- 權限：新表與新函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，不新增授權。網頁仍經 `hr.my_leave_requests` 與 `hr.my_approval_cases` 進入。

資料庫測試為 `database/tests/test_shift_swaps.py`，使用合成資料。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不送調班與代班人，不受影響。

回復時先切回不含調班的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-shift-swaps.sql`：拿掉 `roster_version.source_case_id`，刪除 `hr.shift_swap`、調班案件與其關卡、處理紀錄，刪除請假案件上的確認關與同意、不同意紀錄，清掉請假的代班人並恢復「代班人必須為空」，恢復案件、關卡與處理紀錄的限制，重建 `approval_case_open`、`approval_case_review`、`approval_case_view`、`roster_review_access`（`20261210220000`）、`approval_case_request`、`leave_request_request`、`leave_request_detail`、`leave_request_card`、`admin_identity_switch_request`（`20261211200000`）與 `roster_workspace_draft`（`20261204165015`）的原函式，刪除新函式，並刪除 journal 列。調班案件、確認紀錄與代班人會一併刪除，需要保存時先匯出；已由調班或代班產生的生效班表保留，要還原班表另列清單處理。

## 未排的日子視為休假

`20261217160000_count_blank_roster_days_as_off` migration 讓調班、代班與請假把已生效班表上沒有排班的日子（未排）當作休假。各單位的班表只記上班的日子、休息日留白，原本這些日子被當成「沒有已生效班表」，因此找不到調班對象與代班人，請假跨過休息日也會被擋下。migration 只取代函式，不異動資料表、欄位、索引、限制或權限，也不寫入任何資料；`CREATE OR REPLACE` 保留各函式的擁有者與權限。

- `hr.roster_effective_day`：沒有那天的班、但本人在那個月的已生效班表上有任何一天時，回傳該版本中標示 `unscheduled` 的休假日；整個月都不在已生效班表上時仍為 NULL。
- `hr.roster_day_content`：比對快照時多比 `unscheduled`，送出後主管把未排的日子改成休假類型時視為原班已異動。
- `hr.roster_case_apply`：核准時，換入未排日子的人新增那一班（含自訂時段），換出的人那天刪除、回到未排，不另寫休假類型。
- `hr.shift_swap_request`：找同仁改為那個月在已生效班表上的在職同仁；找代班人時只列那天休假或未排的人。
- `hr.leave_quote`：只有不在任何已生效班表月份內的日子算缺班表。

資料庫測試在 `database/tests/test_shift_swaps.py` 與 `database/tests/test_leave_requests.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal；網頁不需改版。

回復時以 `psql -1` 執行 `database/tools/rollback-blank-roster-days.sql`，把五個函式還原為 `20261216120000`（前四個）與 `20261211200000`（`leave_quote`）的版本，並刪除 journal 列；不刪除任何資料。已核准的調班或代班產生的生效班表保留；用到未排日子、尚未核准的申請在核准時會因原班已異動而無法核准，需退回申請人。若也要回復調班，先執行這支再執行 `rollback-shift-swaps.sql`。

## 請假的可選日期與時間

`20261217180000_list_leave_days` migration 讓「請假/調班」的請假表單從班表挑選開始與結束，不再自行輸入日期與時間。`hr.leave_request_request` 的 `leaves` 另回傳 `leaveDays`：從該月第一天與今天前 7 天較晚者起，到本人已生效班表的最後一個月底，每個上班日的日期、班別標籤（同 `hr.roster_day_label`）與各段上班時段（台北時間）。休假、未排與沒有時段的日子不列。網頁以這些時段組出半小時一格的下拉選單，另含班次本身的上下班時間，送出仍由原本的檢查把關。其餘行為維持 `20261216120000_add_shift_swaps` 的版本。migration 只取代這個函式，不異動資料表、欄位、索引、限制或權限，也不寫入任何資料；`CREATE OR REPLACE` 保留函式的擁有者與權限。

「單位班表」行事曆沿用 `hr.roster_unit_view` 與班表草稿的班別清單，只顯示已生效的日子，不需新增函式。

資料庫測試在 `database/tests/test_leave_requests.py` 的 `test_leaves_lists_the_days_leave_can_start`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不讀 `leaveDays`，不受影響。新網頁讀不到 `leaveDays` 時，請假表單顯示「暫時無法讀取可請假的日子，請稍後再試。」。

回復時先切回不含行事曆的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-days.sql`，把 `hr.leave_request_request` 還原為 `20261216120000` 的版本並刪除 journal 列；不刪除任何資料。

## 逐班代班人

`20261217200000_add_leave_substitutes` migration 讓請假的每一個受影響班次各自指定代班人（選填），跨天與只請部分時段的請假也可以，每位代班人各自確認。

- 資料表：
  - `hr.leave_substitute`：一班一筆，以案件與班次日期為主鍵，含代班人與送出當時代班人那天的前後內容（`before_day`、`after_day`）。整班請假的日子接整班；只請部分時段的頭尾兩天，排同一班別、只排請假的時段。索引依代班人與日期；啟用 RLS，沒有任何政策。
  - 回填：`hr.leave_request` 已有代班人的請假（正式環境套用前查詢為 0 筆）複製成一筆 `hr.leave_substitute`。
  - 刪除 `hr.leave_request` 的 `substitute_employee_id`、`substitute_days`，以及其部分索引與三個限制。
- 限制：`approval_case_step_confirm_check` 不再要求確認關是第 1 關；確認關仍一定有承接人，只能是等待、同意或不同意。
- 取代的函式：
  - `hr.approval_case_open`：確認人改為清單，依序各排一關確認，排在主管之前；同一人只排一次。
  - `hr.substitute_plan`：多了請假的起迄，只請部分時段時只排那段時間；檢查改為同單位。
  - `hr.approval_case_review`：取回只在任何一位主管核准後擋下；同意與不同意找確認人自己的那一關。
  - `hr.approval_case_view`：所有等待中的確認關同時為目前關卡，承接人以「、」相連；確認人看到自己那一關的位置。
  - `hr.roster_case_busy`、`hr.roster_case_changes`、`hr.roster_workspace_draft`：改讀 `hr.leave_substitute`，每位代班人每一天各一筆。
  - `hr.leave_request_request`：試算的每個班次回傳今天起可代班的同仁（`candidates`），試算與送出接受 `substitutes`（每班的日期與代班人）；逐班與同一人的多天一起檢查。舊網頁送出 `substituteId` 時回覆 409「頁面已更新，請重新整理後再試。」。
  - `hr.leave_request_detail`、`hr.leave_request_card`：明細列出每位代班人的確認狀態與班表變更，代班人只看到自己要接的班；卡片依日期列出代班人。
  - `hr.shift_swap_request`：找同仁不再區分調班與代班；確認與不同意找自己的那一關。
- 權限：新表與取代後的函式撤銷 PUBLIC、`anon`、`authenticated`、`service_role`、`hr_collector`、`hr_line_web_test`、`hr_line_web_tunnel` 與 `hr_web_pilot` 的權限，不新增授權。

資料庫測試在 `database/tests/test_shift_swaps.py`（`test_parallel_confirmations`、`test_substitutes_by_shift`、`test_one_substitute_on_neighbouring_days`、`test_partial_shift_cover` 等）。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；推送前的舊網頁選了代班人時會收到「頁面已更新」。

回復時先切回逐班代班人之前的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-substitutes.sql`：把代班人搬回 `hr.leave_request` 的兩個欄位並恢復限制與索引，確認關限制恢復為只在第 1 關，重建各函式的前一版，刪除 `hr.leave_substitute` 並刪除 journal 列。有請假指定多位代班人、只代部分時段、代班超過一班，或確認關不在第 1 關時，腳本拒絕執行，需先匯出並處理這些案件。

## 調班限同單位與新增假別

`20261222100000_limit_swaps_to_unit_and_add_leave_types` migration 讓調班只能找同單位的同仁，並新增三種假別。不新增資料表或欄位，也不寫入任何資料；`CREATE OR REPLACE` 保留函式的擁有者與權限。

- 限制：`hr.leave_request` 的假別多了 `prenatal` 產檢假、`injury` 公傷假、`parental` 育嬰假，共十種，都依班次計算時數。
- `hr.shift_swap_request`：找同仁只列申請人所屬單位、在職、那個月在已生效班表上的人；對象日期、試算與送出遇到別單位的同仁時回覆 422「只能和同單位的同仁調班，請重新整理後再選。」。已送出的案件不受影響。
- `hr.leave_request_request`：送出時接受新假別。

資料庫測試在 `database/tests/test_shift_swaps.py` 的 `test_swap_people_and_dates` 與 `database/tests/test_leave_requests.py` 的 `test_every_leave_type_is_taken`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁只會看到同單位的名單，不受影響。

回復時先切回七種假別的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-swap-unit-and-leave-types.sql`，把兩個函式與假別限制還原為 `20261217200000` 的版本並刪除 journal 列；不刪除任何資料。已有產檢假、公傷假或育嬰假的申請時會拒絕執行，需先處理。若也要回復逐班代班人，先執行這支。

## 長假

`20261222140000_add_long_leave` migration 讓請假可以改以天申請（長假），並讓班表、出勤與簽核認得已核准的長假。不新增資料表、索引或觸發器，不寫入任何業務資料；`CREATE OR REPLACE` 保留函式的擁有者與權限。

- 欄位與限制：`hr.leave_request` 新增 `by_day`（預設 `false`）。長假的 `starts_at` 為開始日 00:00，`ends_at` 為結束日隔天 00:00（台北時間），不超過 2 年，不能是特休；`minutes` 為送出當時已排班次的時數，可以是 0。依班次的請假時數仍須大於 0。
- 新增的內部函式（擁有者 `hr`，不授權給其他角色）：
  - `hr.leave_taken(請假, 歸屬日)`：某件請假對某個歸屬日的班次涵蓋哪段時間，出勤與工時都用它判斷。
  - `hr.employee_month_shifts(員工, 月份)`：一人一個月的班次時段，含歸屬日。
  - `hr.leave_day_quote(員工, 開始日, 結束日)`：長假的天數、已排班次與時數，以及沒有已生效班表的天數。
  - `hr.long_leaves(員工們, 起日, 迄日, 是否含假別)`：期間內已核准的長假。
- 調整的函式：
  - `hr.leave_request_request`、`hr.leave_request_detail`、`hr.leave_request_card`：接受 `byDay`、`firstDate`、`lastDate`，回傳 `byDay` 與 `days`。
  - `hr.attendance_shifts`、`hr.attendance_month`、`hr.employee_month_minutes`、`hr.case_month_hours`：長假依歸屬日計算；`attendance_month` 另回傳 `longLeaves`。
  - `hr.shift_swap_plan`、`hr.substitute_plan`：長假期間不能調班或代班。
  - `hr.roster_draft_save`、`hr.roster_member_submit`：已核准的長假日不能排班，只能清除，清除後才能送出。
  - `hr.roster_packet_members`（兩個簽章）、`hr.roster_unit_stage`、`hr.roster_member_states`：整個月都在長假的人狀態為 `leave`，不列入應交件人數。
  - `hr.roster_unit_view`、`hr.roster_review_month`：另回傳 `longLeaves`，前者不含假別。
  - `hr.home_attention_counts`：退回的長假以開始日判斷能否重新送出。

資料庫測試在 `database/tests/test_long_leave.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不送 `byDay`，不受影響。

`20261222170000_open_leave_months_ahead` 改寫 `hr.leave_request_request` 的 `leaves`：可查的月份由「本月或本人已生效班表的最後一個月」改為往後 12 個月，本人已生效班表或長假（簽核中或已核准）更晚時到那個月。`leaveDays` 仍只列到已生效班表的最後一個月。不修改資料。回復時以 `psql -1` 執行 `database/tools/rollback-leave-months-ahead.sql`，網頁依回傳的月份顯示，不必先切回部署。

回復長假時先切回不含長假的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-long-leave.sql`：還原各函式與時數限制，刪除四個新函式、`by_day` 欄位與 journal 列。已有長假申請時會拒絕執行，需先處理。

## 銷假

`20261222200000_add_leave_cancellation` migration 讓已核准的請假可以全部銷假或提前結束。銷假是獨立的簽核案件，核准時才更新原請假。套用時不寫入、回填或刪除任何業務資料；`CREATE OR REPLACE` 保留函式的擁有者與權限。

- 資料表 `hr.leave_cancellation`（擁有者 `hr`，不授權給其他角色）：`case_id`、`leave_case_id`、`employee_id`、`ends_at`（新的結束時間，全部銷假為空）、`minutes`（退回時數）、`before_ends_at`、`before_minutes`、`before_shifts`（更新前的請假）、`covers`（要恢復的代班前後班表）、`reason`。索引 `ix_leave_cancellation_leave` 由請假查銷假。
- 限制條件：`hr.approval_case` 的案件類型加 `leave_cancel`，狀態加只有請假能用的 `cancelled`（已銷假）；`hr.email_notification` 的種類加 `leave_cancel`、`leave_cancel_confirm`。
- 新增的內部函式（擁有者 `hr`，不授權給其他角色）：
  - `hr.leave_cancel_request`：銷假的試算與送出。
  - `hr.leave_cancel_plan`：取消的班次、時數、代班變動與不能銷假的原因，送出與核准共用。
  - `hr.leave_cancel_apply`：核准時更新原請假，並移除 `hr.leave_substitute` 中被取消班次的資料。
  - `hr.leave_cancel_card`、`hr.leave_cancel_detail`：清單卡片與明細。
- 調整的函式：
  - `hr.leave_request_request`：`leaveQuote` 與 `leaveSubmit` 帶 `cancelCaseId` 時轉送銷假；申請清單、待確認、明細與取回加入銷假。
  - `hr.leave_request_detail`：另回傳能否銷假、銷假案件與原訂結束時間。
  - `hr.approval_case_request`、`hr.shift_swap_request`：簽核與代班人確認加入銷假。
  - `hr.roster_case_changes`、`hr.roster_case_busy`：銷假要恢復的代班班次，處理中不能再調班或代班。
  - `hr.case_month_hours`：銷假的工時變化。
  - `hr.annual_leave_balance`：請假核准後才設定起始餘額時，銷假另外加回時數。
  - `hr.email_due_items`、`hr.home_attention_counts`：通知與首頁待辦加入銷假。

資料庫測試在 `database/tests/test_leave_cancellation.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不送 `cancelCaseId`，不受影響。

回復時先切回不含銷假的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-cancellation.sql`：還原十個函式與三個限制條件，刪除五個新函式、`hr.leave_cancellation` 與 journal 列。已有任何銷假申請時會拒絕執行，避免遺失更新前的請假內容。若也要回復長假，先執行這支。

## 調班改到自己的休假日

`20261228090000_allow_own_day_swaps` migration 讓員工不找同仁，把自己的班改到自己的休假日。不新增資料表、欄位、索引或函式，除 journal 列外不寫入資料；`CREATE OR REPLACE` 保留函式的擁有者與權限。規則見[開發規範 §3.3](../docs/development-requirements.md#33-臨時調班與請假)。

- `hr.shift_swap`：`target_employee_id` 改為可空值，空值表示改到自己的休假日；限制 `shift_swap_own_day_check` 要求沒有對象時兩個日期不同。
- `hr.shift_swap_plan`、`hr.roster_swap_changes`：沒有對象時檢查規則，並把兩天的內容整個對調，時段移到新的日期。
- `hr.shift_swap_request`：`swapDates`、`swapQuote` 與 `swapSubmit` 可以不帶 `targetId`；`swapDates` 改列本人的休假日，送出後沒有確認關。
- `hr.shift_swap_detail`：沒有對象時 `target` 為空，給路徑上主管的明細另有 `staffing`（兩天的單位上班人數）。
- `hr.shift_swap_card`、`hr.leave_request_request`、`hr.roster_workspace_draft`：清單、申請與班表標示接受沒有對象的調班。

資料庫測試在 `database/tests/test_own_day_swaps.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁一定會帶對象，不受影響。

回復時先切回調班一定有對象的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-own-day-swaps.sql`，還原七個函式、限制與 `NOT NULL` 並刪除 journal 列。已有改到自己休假日的調班時會拒絕執行，需先處理。

## 退回的申請與請假、調班的限制

`20270106090000_clear_leave_and_swap_dead_ends` migration 讓退回的申請可以取消，並補上請假、調班、代班與加班之間的檢查。不新增資料表、欄位、索引、檢視表或觸發器，除 journal 列外不寫入資料；沿用的函式保留擁有者與權限。規則見[開發規範 §3.3](../docs/development-requirements.md#33-臨時調班與請假)。

- 限制條件：`hr.approval_case` 的狀態加 `dropped`（已取消），`hr.approval_case_event` 的動作加 `cancel`（取消申請）。
- 新增的內部函式（擁有者 `hr`，不授權給其他角色）：
  - `hr.approval_case_stalled`：目前關卡的簽核人是否已失效。
  - `hr.roster_shift_conflict`：某段班次是否落在本人的請假期間內，或和加班重疊。
  - `hr.roster_case_incoming`：處理中的調班、代班會換來的班。
- 調整的函式：
  - `hr.approval_case_review`、`hr.approval_case_view`、`hr.approval_updates`、`hr.home_attention_items`：取消申請、簽核人失效時取回、對方不同意後重新送出，以及首頁件數。
  - `hr.leave_request_request`、`hr.overtime_request_request`、`hr.punch_correction_request`、`hr.profile_change_request`：取回帶 `returned: true` 時為取消申請；`leaves` 接受 `previousCaseId`，重新送出時可選到原本的開始日。
  - `hr.leave_request_detail`、`hr.leave_cancel_detail`、`hr.leave_cancel_request`、`hr.leave_cancel_plan`：重新送出的期限；`leave_cancel_plan` 多一個參數，刪除後重建。
  - `hr.shift_swap_detail`、`hr.shift_swap_plan`、`hr.shift_swap_request`、`hr.substitute_plan`、`hr.overtime_quote`、`hr.roster_case_apply`、`hr.roster_unit_sheet_check`：班次、請假與加班的互相檢查，以及核准時檢查對方是否在職。

資料庫測試在 `database/tests/test_request_dead_ends.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁不送 `returned` 與 `previousCaseId`，不受影響。

回復時先切回沒有取消申請的網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-dead-ends.sql`，還原 19 個函式與兩個限制，刪除三個新函式與 journal 列。舊限制不認得「已取消」，這些案件改為「已取回」；對方不同意且還沒重新送出的案件改回「已駁回」，其他資料不變。

## 請假與調班的清單、單位班表

`20270107090000_tidy_leave_and_swap_lists` migration 調整五個函式。不新增資料表、欄位、索引、限制條件、函式或權限，除 journal 列外不寫入資料。規則見[開發規範 §3.3](../docs/development-requirements.md#33-臨時調班與請假)。

- `hr.roster_unit_view`：多回傳 `leaveDays`，列出整班都在已核准請假內的人員與日期，不含假別，範圍為該月與前後各一週。單位成員看到完整內容；不在單位內的主管與系統管理者只拿到 `leaveDays`，其他人仍為空值。
- `hr.leave_request_request`：`leaves` 的簽核中申請不分月份都列出；依班次的請假在有請到班的月份列出，`monthMinutes` 依班次的歸屬日計算。
- `hr.home_attention_items`：退回的請假或調班已有較新的申請在簽核中或已核准時不列入。
- `hr.shift_swap_request`：`swapDates` 不列兩人同班別的同一天，並以 `sameShift` 說明原因。
- `hr.shift_swap_plan`：兩人同一天的班別、時段與值班都相同時不能互換。

資料庫測試在 `database/tests/test_leave_lists.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；舊網頁會忽略新增的欄位，不受影響。

回復時先切回前一個網頁部署，再以 `psql -1` 執行 `database/tools/rollback-leave-and-swap-lists.sql`，還原五個函式並刪除 journal 列。

## 全單位排班的每日人數

`20270108090000_leave_out_of_sheet_staffing` migration 新增一個函式、調整三個函式。不新增資料表、欄位、索引或限制條件，除 journal 列外不寫入資料。規則見[開發規範的全單位排班](../docs/development-requirements.md#全單位排班)。

- `hr.whole_leave_days(員工編號陣列, 起日, 迄日)`：新增，列出整班都在已核准請假內的人員與日期，不含長假與假別。只有 `hr` 可以執行。
- `hr.roster_unit_sheet`、`hr.roster_review_month`：多回傳 `wholeLeaveDays`，範圍為前一月最後一天到該月月底，供全單位排班、自動排班與主管簽核的月表使用。
- `hr.roster_unit_view`：改用新函式，回傳內容不變。

資料庫測試在 `database/tests/test_sheet_leave_days.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁；網頁需要 `wholeLeaveDays`，不能先於資料庫上線。

回復時先切回前一個網頁部署，再以 `psql -1` 執行 `database/tools/rollback-sheet-leave-days.sql`，還原三個函式，刪除新函式與 journal 列。

## 全單位排班的提醒標準

`20270110090000_tell_what_a_month_lacks` migration 新增一個唯讀函式、調整兩個函式。不新增資料表、欄位、索引或限制條件，除 journal 列外不寫入資料。須在 `20270109090000` 之後套用。規則見[開發規範的全單位排班](../docs/development-requirements.md#全單位排班)。

- `hr.roster_sheet_rules(單位, 月份, 員工編號陣列)`：新增，回傳單位的自動排班設定、到職與離職日、該月最近一次自動排班的每人休假天數、上個月月底的連續上班天數；單位沒有設定時另回傳近 6 個月上班日的起迄時間。只有 `hr` 可以執行。
- `hr.roster_unit_sheet`、`hr.roster_review_month`：本月與之後的月份多回傳 `rules`，已過去的月份為 null。

網頁伺服器把 `rules` 換算成提醒標準後才傳給瀏覽器。資料庫測試在 `database/tests/test_sheet_rules.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，再到 Supabase `wjcch.hr` 套用 migration 並寫入 journal，最後推送網頁。舊網頁可以使用新函式；沒有 `rules` 時新網頁只顯示值班提醒。

回復時先切回前一個網頁部署，再以 `psql -1` 執行 `database/tools/rollback-sheet-rules.sql`，還原兩個函式，刪除新函式與 journal 列。

## 全單位排班送出前核對進度

`20270109090000_keep_saved_sheet_changes_on_send` migration 只調整 `hr.roster_approval_request`。不新增資料表、欄位、索引或限制條件，權限不變，除 journal 列外不寫入資料。

- `unitSend` 多接受 `revision`，即送出者畫面上的已儲存進度版本，沒有進度時為 0。與 `hr.roster_unit_plan` 目前的版本不同時回傳 409 與 `stale`，不送出，也不刪除已儲存的進度。
- 沒有帶 `revision` 的請求（舊畫面）維持原本的行為。沒有送出權限的人仍回傳 403。

資料庫測試在 `database/tests/test_unit_roster_sheet.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境的函式與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。新舊網頁都能使用。

回復時以 `psql -1` 執行 `database/tools/rollback-keep-saved-sheet-changes.sql`，還原函式並刪除 journal 列。網頁不必切回，舊函式會略過 `revision`。

## 全單位排班已儲存、尚未送出的提示

`20270111090000_tell_what_is_saved_of_a_sheet` migration 只調整 `hr.roster_approval_request`。不新增資料表、欄位、索引或限制條件，權限不變，除 journal 列外不寫入資料。須在 `20270109090000` 之後套用。

- `state` 對能送出該單位的主管多回傳 `unitPlan`：「全單位排班」已儲存進度的人數、天數、儲存者與時間，沒有進度時為 null。已離職或調離單位的人不計。其他人的回傳內容不變。

資料庫測試在 `database/tests/test_unit_roster_sheet.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境的函式與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。新舊網頁都能使用；沒有 `unitPlan` 時新網頁不顯示提示。

回復時以 `psql -1` 執行 `database/tools/rollback-saved-sheet-notice.sql`，還原函式並刪除 journal 列。網頁不必切回。

## 調單位後的班表銜接

`20270112090000_carry_rosters_across_units` migration 新增兩個函式並調整十個函式。不新增資料表、欄位、索引或限制條件，除 journal 列外不寫入資料。須在 `20270111090000` 之後套用。

- 新增 `hr.roster_days_elsewhere`：指定人員與日期在其他單位已生效的班，附單位名稱。`in_force` 表示目前以那一天為準。
- 新增 `hr.roster_version_overlaps`：一份班表與本人其他班次重疊的日期。被這份班表取代的原單位班次，以及原單位未生效的班表都不算重疊。
- `roster_unit_sheet`、`roster_review_month` 多回傳 `elsewhere`；`roster_workspace_draft` 併入原單位的班並以 `unit` 標示；`roster_sheet_rules` 的跨月連續上班計入原單位的班。
- `roster_unit_sheet_check`、`roster_approval_version_issue`、`roster_member_submit` 改用同一個重疊判斷。`roster_unit_sheet_check` 與 `roster_member_submit` 擋下改排已有請假申請的原單位班次。`roster_member_submit` 與 `roster_unit_sheet_send` 把被取代的特休假與補休假加回餘額。
- `roster_copy_version_days`：原單位產生新版本時，略過新單位已改排並生效的日子。
- `roster_case_apply`：原單位留下的草稿不再擋下調班與代班；簽核中的班表仍會擋下。

兩個新函式只授權給 `hr`。資料庫測試在 `database/tests/test_rosters_across_units.py`。部署時先在 `wjcch_db_test.hr` 套用並執行資料庫測試，核對正式環境的函式與 migration 的基礎相同，再到 Supabase `wjcch.hr` 套用並寫入 journal，最後推送網頁。新舊網頁都能使用；舊網頁不標示原單位。

回復時以 `psql -1` 執行 `database/tools/rollback-rosters-across-units.sql`，還原十個函式、移除兩個新函式並刪除 journal 列。網頁不必切回。
