import { bindingFailureLimit } from "./binding-policy"

export type BindingErrorBody = {
  error: string
  detail?: string
  incomplete?: true
  remainingAttempts?: number | null
  restart?: true
}

// A failed match cannot tell a typo from an employee record that lacks the ID number or birth date,
// and saying which would reveal whether an ID number belongs to an employee.
export const unregisteredDataHint = "若確認輸入無誤，可能是員工主檔尚未登記您的身分證字號（或居留證號）或出生日期。"
  + "請洽資訊單位補登，並告知您的員工編號、姓名及缺少的資料。"

export function bindingErrorBody(outcome: string | undefined, remainingAttempts?: number | null): { body: BindingErrorBody; status: number } {
  switch (outcome) {
    case "locked": return { status: 423, body: { error: `比對失敗已達 ${bindingFailureLimit} 次，請於原驗證期限結束後再試。`,
      detail: unregisteredDataHint, remainingAttempts: 0, restart: true } }
    case "expired": return { status: 410, body: { error: "這次綁定驗證已逾時，請重新確認 LINE 身分。", restart: true } }
    case "mismatch": return { status: 422, body: { error: "員工資料比對未通過，請核對證件號碼及出生日期。",
      detail: unregisteredDataHint, remainingAttempts } }
    case "birth_date_missing": return { status: 422, body: { error: "員工主檔缺少您的出生日期，暫時無法完成綁定。",
      detail: "請洽資訊單位補登出生日期，並告知您的員工編號與姓名。補登完成後再重新驗證。", incomplete: true, remainingAttempts } }
    case "match_required": return { status: 409, body: { error: "請重新比對員工資料後再確認綁定。", restart: true } }
    case "binding_conflict": return { status: 409, body: { error: "目前無法完成綁定。請重新確認 LINE 身分。", restart: true } }
    case "pilot_denied": return { status: 403, body: { error: "此 LINE 帳號尚未開放本次驗收。" } }
    case "ineligible": return { status: 403, body: { error: "目前無法使用這個身分登入。" } }
    default: return { status: 503, body: { error: "暫時無法連線，請稍後重試。" } }
  }
}
