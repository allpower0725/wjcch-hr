# 主管簽核改名 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「班表簽核」改名為「主管簽核」，網址改為 `/approvals`，舊網址永久轉址，班表行為不變。

**Architecture:** 頁面檔從 `web/app/roster/approvals/page.tsx` 搬到 `web/app/approvals/page.tsx`；`next.config.ts` 以 `redirects()` 把 `/roster/approvals` 永久轉到 `/approvals`（Next.js 轉址自動保留查詢參數）。功能定義沿用 `rosterApprovalFeature` 這個匯出名稱，只改 slug、名稱與說明，避免動到其他工作階段正在修改的 `portal.tsx`。

**Tech Stack:** Next.js 16、React 19、node:test

**Spec:** `docs/superpowers/specs/2026-12-10-punch-correction-design.md` §5

## Global Constraints

- 名稱「主管簽核」，卡片說明「簽核班表、查看知會」。
- 身分切換說明「以員工或主管身分驗收班表與主管簽核」。
- 頁內「班表簽核與知會」清單、單位班表、案件明細、`/api/roster/approval` 的行為與文字不變。
- 沒有資料庫異動。
- `web/lib/features.ts` 有其他工作階段未提交的修改，提交時只暫存本計畫的區塊。

## Review Focus

- 帶查詢參數的舊網址（`/roster/approvals?month=2027-01&case=5&from=inbox`）轉到新網址後參數完整。
- LINE 登入返回：`/liff?returnTo=/roster/approvals` 仍回到主管簽核（`featureForPath` 同時接受新舊路徑）。
- 首頁卡片連到 `/approvals`，返回按鈕的可讀名稱為「返回主管簽核」。
- 單位選單、月份切換與案件連結都導向 `/approvals`，不經過轉址。
- 身分切換中的主管簽核照常顯示。

---

### Task 1: 新網址、轉址與功能定義

**Files:**
- Create: `web/lib/features.test.ts`
- Create: `web/app/approvals/page.tsx`（由 `web/app/roster/approvals/page.tsx` 搬移）
- Delete: `web/app/roster/approvals/page.tsx`
- Modify: `web/next.config.ts`、`web/lib/features.ts`、`web/components/roster-approval-actions.tsx`、`web/components/roster-review-overview.tsx`、`web/components/roster-unit-select.tsx`

- [ ] **Step 1: 寫失敗的測試** `web/lib/features.test.ts`

```ts
test("the approvals feature answers its new and old paths", () => {
  assert.equal(featureForPath("/approvals"), rosterApprovalFeature)
  assert.equal(featureForPath("/roster/approvals"), rosterApprovalFeature)
  assert.deepEqual([rosterApprovalFeature.slug, rosterApprovalFeature.title, rosterApprovalFeature.description],
    ["approvals", "主管簽核", "簽核班表、查看知會"])
  assert.equal(identitySwitchFeature.description, "以員工或主管身分驗收班表與主管簽核")
})
```

- [ ] **Step 2: 執行確認失敗**：`npm.cmd test`，預期此測試 FAIL。
- [ ] **Step 3: 實作**：`features.ts` 改 slug、名稱、說明與身分切換說明；`featureForPath` 接受兩個路徑。`next.config.ts` 加 `redirects: async () => [{ source: "/roster/approvals", destination: "/approvals", permanent: true }]`。搬移頁面並把 `PageProps<"/roster/approvals">` 與所有 `/roster/approvals` 連結改為 `/approvals`。
- [ ] **Step 4: 執行確認通過**：`npm.cmd test` 全數通過；`npx.cmd tsc --noEmit -p .` 無錯誤。

### Task 2: 文件

**Files:**
- Modify: `docs/development-requirements.md`（§2.1、§2.5、§3.2）、`docs/approval-workflow.md`、`web/README.md`、`docs/superpowers/specs/2026-12-10-punch-correction-design.md`（狀態與 §5）

- [ ] **Step 1**：功能名稱改為「主管簽核」，網址改為 `/approvals` 並註明舊網址轉址；頁內清單名稱「班表簽核與知會」不變。
- [ ] **Step 2**：`grep -rn "班表簽核" docs/development-requirements.md docs/approval-workflow.md web/README.md` 只剩「班表簽核與知會」與單位標題「○○班表簽核」。

### Task 3: 驗證與交付

- [ ] **Step 1**：`npx.cmd next build` 成功，路由表有 `/approvals`、沒有 `/roster/approvals` 頁面。
- [ ] **Step 2**：本機預覽確認 `/roster/approvals?month=2027-01` 以 308 轉到 `/approvals?month=2027-01`，首頁卡片與頁面標題為「主管簽核」，主控台與伺服器無錯誤。
- [ ] **Step 3**：只暫存本計畫的檔案與 `features.ts` 中本計畫的區塊，提交並推送 `main`，確認 Vercel 部署 READY，線上舊網址轉址正常。
