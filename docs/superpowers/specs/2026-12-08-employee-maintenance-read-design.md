# 員工資料維護（唯讀）與 LINE 大頭照設計

- 日期：2026-12-08
- 狀態：使用者已核准（2026-12-07，LIFF Scopes 已確認勾選 `profile`）
- 範圍：「員工資料維護」的首頁卡片、員工清單與明細（唯讀），以及從 LINE 登入取得的員工大頭照
- 前置：[功能使用授權](2026-12-07-feature-access-design.md)

## 1. 目的

院級、部級、系統管理者與個別指定的人員要能查看全院員工的資料。這一步先做查看，第 3 步再加新增、編輯與異動紀錄。清單和明細顯示員工大頭照，預設為人像圖示，員工完成 LINE 綁定且 LINE 有設大頭照時改用 LINE 大頭照。

## 2. 目標、非目標與反目標

**目標**

- 首頁「管理服務」的「員工資料維護」卡片只給「功能使用授權」判定可用的人看到，判定以實際登入的人為準，不套用「身分切換」。
- 清單可依姓名、員編搜尋，依單位（含下層）與在職狀態篩選。每人一列，寬螢幕欄位對齊，窄螢幕換行。
- 明細在開啟時才讀取，分基本資料、任職、聯絡、出勤、備註五區。
- 每次 LINE 登入（含首次綁定）以 LINE 驗證回傳的大頭照網址更新綁定；解除綁定時清除。

**非目標**

- 新增、編輯、異動紀錄（第 3 步）。
- 學歷、證照、卡機帳號、主管指派的編輯。查看在驗收時加入，見 §7。
- 上傳或保存照片檔案；大頭照只存 LINE 的圖片網址。
- 其他頁面（頁首、LINE 綁定管理）顯示大頭照。

**反目標（即使能運作也算失敗）**

- 沒有使用權的人讀得到任何員工資料，或看得到卡片。
- 打開清單就把全院的身分證號、生日、地址送到瀏覽器。
- 大頭照網址採用瀏覽器送來的值，或接受 LINE 以外的網址。
- 記錄大頭照失敗導致 LINE 登入失敗。
- 解除綁定後仍保留或顯示該員工的 LINE 大頭照。

## 3. 使用者已確認的決定

| 項目 | 決定 |
|---|---|
| 名稱 | 卡片與頁面都叫「員工資料維護」，與功能授權名稱一致 |
| 清單欄位 | 大頭照、姓名、員編、單位、職務・職稱、聘用類別、到職日、資料不全標示 |
| 篩選 | 搜尋姓名、員編；單位（選上層含所有下層）；狀態預設「在職」，可選留職停薪、離職、全部 |
| 個資 | 清單只帶「有沒有填」身分證號與生日；明細完整顯示身分證號 |
| 大頭照來源 | 伺服器驗證 LINE ID token 後，取回傳資料中的 `picture`；只接受 `https://profile.line-scdn.net/` 開頭、路徑只含英數與 `._~/-`、不含 `..`、全長 ≤ 530 字元的網址 |
| 大頭照儲存 | 只存網址在有效綁定上；首次綁定時先暫存在登入流程，完成綁定後搬到綁定；解除綁定清除 |
| 大頭照顯示 | 載入 LINE 的 `/large`（200 × 200），失敗或沒有照片時顯示人像圖示 |
| 新按鈕 | 每列的「查看」、明細的「關閉」，加入規格 §2.5 |

## 4. 資料庫

兩個 migration，先套用 `wjcch_db_test.hr` 並測試，再套用 Supabase `wjcch.hr` 並寫入 journal。

**`20261208100000_add_line_profile_picture`**

- `hr.employee_line_binding` 新增 `picture_url`（限 LINE 圖片網址）與 `picture_checked_at`。
- `hr.line_login_session` 新增 `picture_url`，首次綁定進行中暫存。
- `hr.confirm_line_binding` 建立綁定時帶入暫存的網址，其餘不變。
- `hr.record_line_picture(登入憑證, 網址)`：已綁定的登入更新綁定，綁定中的登入更新暫存；網址不合格時不寫入並回傳 false。
- `hr.line_web_pilot_picture(登入憑證, 網址)`：只接受正式 LINE 頻道的登入，開放給 `hr_web_pilot`。
- 觸發器：`revoked_at` 由空值改為有值時清除 `picture_url` 與 `picture_checked_at`。
- 本機測試入口 `hr.line_web_test_picture` 放在 `database/tools/line-web-test-functions.sql`。

**`20261208110000_add_employee_maintenance_read`**

- `hr.employee_maintenance_overview(員工)`：`{ viewerId, units: [{ id, name, parentId, depth }], employees: [...] }`，員工含清單欄位、`hasNationalId`、`hasBirthDate`、`avatarUrl`。
- `hr.employee_maintenance_record(員工)`：單一員工完整資料，含單位路徑、LINE 綁定時間與 `avatarUrl`。
- `hr.employee_maintenance_list(登入憑證)`、`hr.employee_maintenance_detail(登入憑證, 員工)`：核對登入與 `employee_maintenance` 使用權；401「請重新登入。」、403「沒有使用「員工資料維護」的權限。」、404「找不到這位員工，請重新載入。」。開放給 `hr_web_pilot`。

兩者都不回填、不修改既有資料。回復腳本 `rollback-employee-maintenance-read.sql`、`rollback-line-profile-picture.sql`，依相反順序執行。

## 5. 網頁

- `/api/line/verify` 驗證成功、建立登入或綁定中的登入後，呼叫大頭照記錄；錯誤一律忽略。
- 頁面 `/employees`、API `POST /api/employees`（`{ action: "detail", employeeId }`），沿用功能使用授權的來源與格式檢查。
- 首頁以 `hr.login_access_features` 決定是否顯示卡片。
- 篩選區的「搜尋員工」「單位」「人事狀態」標籤放在欄位左側，手機三列、寬螢幕一列；搜尋框以預留文字提示「輸入姓名或員工編號」（2026-12-08 驗收調整）。文字放大到容器不足 17rem 時，標籤改回欄位上方。
- 大頭照使用 UI SDK Avatar，`referrerPolicy="no-referrer"`、`loading="lazy"`，圖片與姓名並列時 `alt=""`。
- 明細以對話框呈現，手機為全螢幕面板。

## 6. 驗收

- 資料庫測試（合成資料）：使用權（院級、部級、管理者、個別指定可讀；單位主管、一般員工、已移除指定、非在職被拒）、401／404、清單不含證號生日地址、單位與明細欄位、大頭照記錄、首次綁定帶入、更新與清空、解除綁定清除、拒絕非 LINE 網址、權限設定。
- 網頁：搜尋與篩選、大頭照網址驗證的單元測試；本機 320 CSS px、200% 文字、鍵盤與觸控；`npm test`、build。
- 正式環境：套用後以 `hr` 角色核對清單人數；使用者重新以 LINE 登入後，確認有收到大頭照網址（只看筆數）。

## 7. 驗收調整：明細補上其他人事資料（2026-12-08）

使用者驗收時發現明細少了學歷、證照等資料。核對正式環境（只看筆數）：學歷 72 人各 1 筆（皆為最高學歷），證照 49 人 57 筆（證號與效期都未登錄），現任主管職 11 人 13 筆，卡機帳號 73 人各 2 筆（兩台卡機同號），舊打卡編號 73 人。使用者確認全部補進明細，並修正院內分機的顯示。

- migration `20261208120000_add_employee_maintenance_details` 只改寫 `hr.employee_maintenance_record`，另外回傳 `managerRoles`（現任，附單位路徑）、`education`、`licenses`（取自 `hr.v_employee_license`）、`punchAccounts`、`zkUserId`。清單、入口、權限與資料都不變。回復腳本 `rollback-employee-maintenance-details.sql` 還原第 2 步的函式。
- 明細分基本資料、任職、學歷、證照、聯絡、出勤、備註。任職加「主管職」；證照標示「有效、已過期、尚未生效、效期未登錄」；聯絡的「院內分機」獨立一列，不再接在市話後面；出勤加「打卡帳號」（各卡機同號時合併）與「舊打卡編號」。
- 這些資料都只能查看；主管職與打卡帳號是否開放編輯，留到第 3 步討論。
