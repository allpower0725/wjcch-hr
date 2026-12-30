# 使用說明 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 免登入的圖文使用說明，依需求與身分分類；本計畫為第一步。

**Architecture:** 內容是 `web/lib/help.ts` 的純資料，由 `/help` 路由的伺服器元件呈現，不讀資料庫。截圖由腳本對本機測試站拍攝，同時輸出標記位置，畫面以 HTML 疊上編號。

**Tech Stack:** Next.js 16、React 19、UI SDK、GSAP、Playwright（僅拍攝）。

**Spec:** `docs/superpowers/specs/2026-12-30-help-center-design.md`

## Global Constraints

- 截圖只使用虛構人員，不得出現真實同仁資料。
- 不異動資料庫；系統管理者的功能不寫入說明。
- 最小字級 1rem，觸控目標至少 48 × 48 CSS px，支援 320 px 寬與 200% 文字。
- 動效支援 `prefers-reduced-motion` 並在卸載時清理。

## Review Focus

- 未登入開啟 `/help` 及其各頁：看得到完整說明，不出現登入畫面。
- 資料庫無法連線時開啟說明：仍看得到內容。
- 不存在的項目或身分網址：顯示找不到頁面。
- 「準備中」的項目：不能點選，直接輸入網址也顯示找不到頁面。
- 已儲存過首頁排序的人：新卡片出現在最後，不影響原順序。

### Task 1: 截圖

**Files:** Create `scripts/help-shots/seed.py`、`scripts/help-shots/shoot.cjs`、`web/public/help/*.webp`、`web/lib/help-shots.json`

**Interfaces:** Produces `help-shots.json`：`{ [name]: { width, height, marks: [x, y, w, h][] } }`，座標為圖片的百分比。

- [ ] 複製測試資料庫後交換名稱，在副本建立虛構的護理與行政單位；完成後交換回來。
- [ ] 逐一拍攝第一步的畫面，核對沒有切換身分橫幅與真實資料。

### Task 2: 內容與入口

**Files:** Create `web/lib/help.ts`、`web/lib/help.test.ts`；Modify `web/lib/features.ts`、`web/components/feature-icons.ts`、`web/components/feature-art.tsx`、`web/components/portal.tsx`

**Interfaces:** Produces `helpFeature`、`helpGroups`、`findGuide(path: string[]): HelpPage | undefined`、`helpPaths(): string[][]`。

- [ ] 測試：每個可用項目都找得到說明；`findGuide(["roster"])` 為身分選擇頁；準備中與不存在的路徑為 `undefined`；每張引用的截圖都存在於 `help-shots.json`，標記數與說明數相同；`orderBySaved` 將 `help` 排在最後。
- [ ] 實作後 `npm test` 全數通過。

### Task 3: 頁面

**Files:** Create `web/app/help/page.tsx`、`web/app/help/[...path]/page.tsx`、`web/components/help-*.tsx`、`web/components/help.module.css`

- [ ] `/help` 需求清單、身分選擇頁、步驟頁、放大圖片對話框、常見問題與側欄列車。
- [ ] 檢查 1280、768、320 px、200% 文字、鍵盤操作、減少動態效果、未登入與資料庫中斷。

### Task 4: 文件與上線

- [ ] 更新 `docs/development-requirements.md` 與 `web/README.md`，`npm run typecheck`、`npm test`、`npm run build` 通過後推送 `main`，確認 Vercel 已更新。
