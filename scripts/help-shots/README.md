# 使用說明的截圖

`web/public/help/` 的圖片與 `web/lib/help-shots.json` 的標記位置由這裡產生。說明頁不需登入就能看，所以截圖只使用 `seed.py` 與 `seed_requests.py` 建立的虛構人員。

截圖使用自己的資料庫 `wjcch_db_help` 與自己的連接埠 3210。本機測試資料庫 `wjcch_db_test` 只會被讀取，不影響其他正在使用它的程式。

畫面分成兩半，各用一份資料：

| 名稱 | 內容 | 建立資料 |
|---|---|---|
| `rosters` | 登入、個人資料、排班 | `database.sh make` |
| `requests` | 其他 11 項：LINE、打卡、申請、查詢與主管功能 | `database.sh make requests` |

畫面改版後重拍：

1. `bash scripts/help-shots/database.sh make`（或 `make requests`）：複製測試資料庫並建立虛構單位。
2. 以 `HR_LINE_TEST=1 HR_HELP_SHOTS=1` 在連接埠 3210 啟動本機網站（在 `web/` 執行 `npx next dev -p 3210`）。
3. `node scripts/help-shots/shoot.cjs rosters`（或 `requests`）：拍攝該半的全部畫面。加上名稱只重拍該段，例如 `node scripts/help-shots/shoot.cjs requests leave swap`。
4. 逐張核對圖片與標記位置，並執行 `npm test` 核對標記與說明的數量。
5. 停止本機網站，執行 `bash scripts/help-shots/database.sh drop` 刪除這份資料庫。

- 拍攝會真的送出班表與申請。重拍同一段前，先再執行一次第 1 步。
- `requests` 需要當月已過的打卡，建議在下旬重拍，月初的打卡紀錄與統計會很少。
- LINE 訊息是依 `web/lib/line-message.ts` 的文字畫出的示意圖。訊息版型改變時，修改 `requests.cjs` 的 `line`。
