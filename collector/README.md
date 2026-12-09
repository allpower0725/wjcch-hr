# 打卡收集器

collector 只讀院內兩台 GT100，每 5 分鐘一輪，每天另做一次完整對帳。資料先保存於 SQLite，再批次寫入選定的 PostgreSQL 目的地。執行角色為 `hr_collector`。

完整複製本目錄即可獨立部署，包含 `.env`、`.local/` 與 `data/`。安裝、啟停、更新、模式切換及搬移，統一依 [INSTALL.md](INSTALL.md)，所有操作都在本目錄直接使用 Docker Compose。

## 模式與設定

| COLLECTOR_MODE | Compose 設定 | 目的地 |
|---|---|---|
| `test`（範本預設） | `docker-compose.test.yml` | 本機 `5432/wjcch_db.hr` |
| `production` | `docker-compose.yml` | Supabase `wjcch` 專案的 `postgres.hr` |

兩種模式使用同一份程式碼與 `.env.example`。複製範本為同目錄的 `.env`，核對模式、卡機 IP、文字編碼及所選目的地的連線設定。現場卡機為 Big5，範本使用 `DEVICE_ENCODING=cp950`。`.env` 不納入 Git。

每次只連所選目的地。正式模式可省略全部 `LOCAL_DB_*` 設定、本機密碼及本機資料庫網路；測試模式可省略全部 `CLOUD_DB_*` 設定、雲端密碼及 CA。production 強制 TLS `verify-full`。

執行密碼放在本目錄內的 `.local/database/secrets/`：test 掛載 `hr_collector_local_password`，production 掛載 `hr_collector_supabase_password` 與本目錄內的 `.local/database/certs/supabase-ca.crt`。Schema 管理角色 `hr` 的密碼留在維護環境。

兩種模式的送達進度以模式及資料庫 UUID 分開記錄。切回 test 時，會補送 SQLite 中尚未送達本機的紀錄。資料庫維護工具由人工執行，collector 啟動只使用所選目的地。

## 同步排程

| 時機 | 讀取卡機 | 寫入目的地 |
|---|---|---|
| 每 5 分鐘（`POLL_INTERVAL_SECONDS=300`） | 每輪讀卡機狀態；紀錄筆數改變才下載打卡，人數改變才讀使用者名單 | `punch_device` 的狀態欄位、`raw_punch` 的新紀錄、`punch_device_user` 名單，並補送先前未送達的資料 |
| 每日對帳（`RECONCILE_TIME=03:30` 之後的第一輪） | 每台卡機完整下載打卡與名單，不論筆數或人數是否改變 | 兩台卡機都連線成功後，重送近 `RECONCILE_DAYS=7` 天的打卡；目的地以唯一鍵去重，只補缺漏 |

名單只保存帳號與卡機上的姓名，卡機不存 P／H 員工編號；帳號對應哪位員工由人事資料的 `employee_device_mapping` 維護。人數不變的名單異動，例如只改姓名，要到下一次每日對帳才會更新。從卡機刪除的帳號仍留在名單中，`last_synced_at` 早於該卡機的 `users_synced_at` 即表示已刪除。

collector 不寫入人事資料（`employee`、`employee_device_mapping`），也不改卡機的顯示名稱與使用狀態。下載與重送的完成進度分別記錄在 SQLite 的 `meta`，流程細節見[現行架構](../docs/architecture.md#時間與對帳)。

## 健康狀態與資料核對

Docker healthcheck 檢查 `data/status.json` 的模式、新鮮度及最近一輪結果。卡機失聯或目的地寫入失敗會顯示 unhealthy；待送資料仍保存在 SQLite。`once`／`sync` 是一次性操作，使用退出碼與日誌判斷，不產生常駐健康狀態。

在選定目的地以維護帳號執行：

```sql
SELECT d.serial_no, d.last_seen_at AS 最後連線,
       d.record_count AS 卡機筆數, count(p.raw_punch_id) AS 保存筆數,
       max(p.punched_at) AS 最新打卡
FROM hr.punch_device d
LEFT JOIN hr.raw_punch p USING (punch_device_id)
GROUP BY d.punch_device_id ORDER BY d.serial_no;
```

連線預設時區為 `Asia/Taipei`，時間顯示 `+08`。ZKTime 清除卡機舊紀錄後，保存筆數大於卡機筆數屬正常。收集程式只記錄時鐘誤差，不替卡機校時；誤差達 60 秒時「卡機名單查核」會列出，請在卡機選單手動校正。
