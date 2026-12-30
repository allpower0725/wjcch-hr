# 使用說明的截圖

`web/public/help/` 的圖片與 `web/lib/help-shots.json` 的標記位置由這裡產生。說明頁不需登入就能看，所以截圖只使用 `seed.py` 建立的虛構人員。

畫面改版後重拍：

1. `bash scripts/help-shots/database.sh use`：把本機測試資料庫複製一份並交換名稱，在副本建立虛構單位。原本的測試資料庫改名保留，不會變動。
2. 以 `HR_LINE_TEST=1` 啟動本機網站（<http://127.0.0.1:3100>）。
3. `node scripts/help-shots/shoot.cjs`：拍攝全部畫面。加上名稱只重拍該段，例如 `node scripts/help-shots/shoot.cjs roster-office`。拍攝會送出班表，重拍同一段前先執行 `database.sh reset`。
4. 逐張核對圖片，並執行 `npm test` 核對標記與說明的數量。
5. 停止本機網站，執行 `bash scripts/help-shots/database.sh back` 換回原本的測試資料庫。
