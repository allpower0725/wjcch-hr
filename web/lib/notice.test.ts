import assert from "node:assert/strict"
import test from "node:test"
import { noticeParts, withoutStop } from "./notice"

test("a single sentence is all lead, without its full stop", () => {
  assert.deepEqual(noticeParts("請填寫處理原因。"), { lead: "請填寫處理原因", more: "" })
  assert.deepEqual(noticeParts("已儲存"), { lead: "已儲存", more: "" })
  assert.deepEqual(noticeParts(""), { lead: "", more: "" })
})

test("what follows the first sentence is the rest", () => {
  assert.deepEqual(noticeParts("已停用「行政班 08:00–17:00」。已排的班次不受影響。"),
    { lead: "已停用「行政班 08:00–17:00」", more: "已排的班次不受影響" })
})

test("a rest of several sentences keeps its full stops", () => {
  assert.deepEqual(noticeParts("資料已更新。請重新載入。再送出一次。"), { lead: "資料已更新", more: "請重新載入。再送出一次。" })
  assert.deepEqual(noticeParts("資料已更新。請重新載入。再送出一次"), { lead: "資料已更新", more: "請重新載入。再送出一次" })
})

test("a full stop inside brackets does not end the sentence", () => {
  assert.deepEqual(noticeParts("已刪除「開會。帶資料」。異動紀錄會保留。"), { lead: "已刪除「開會。帶資料」", more: "異動紀錄會保留" })
  assert.deepEqual(noticeParts("」已更新。完成。"), { lead: "」已更新", more: "完成" })
})

test("what to do about it follows what happened", () => {
  assert.deepEqual(noticeParts("暫時無法讀取發信清單，請稍後再試。"), { lead: "暫時無法讀取發信清單", more: "請稍後再試" })
  assert.deepEqual(noticeParts("班表已更新，請重新載入。再送出一次。"), { lead: "班表已更新", more: "請重新載入。再送出一次。" })
  assert.deepEqual(noticeParts("這天已核准長假，請假期間不排班。"), { lead: "這天已核准長假，請假期間不排班", more: "" })
  assert.deepEqual(noticeParts("若已送出，請等主管簽核。"), { lead: "若已送出，請等主管簽核", more: "" })
})

test("only a single sentence loses its full stop", () => {
  assert.equal(withoutStop("這天沒有已生效的班表。"), "這天沒有已生效的班表")
  assert.equal(withoutStop("沒有標點"), "沒有標點")
  assert.equal(withoutStop(""), "")
  assert.equal(withoutStop("已儲存。請重新整理。"), "已儲存。請重新整理。")
})
