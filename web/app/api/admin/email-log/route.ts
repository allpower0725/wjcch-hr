import { NextRequest, NextResponse } from "next/server"
import { runEmailDispatch } from "../../../../lib/email-dispatch"
import { dispatchStore } from "../../../../lib/email-dispatch-db"
import { parseEmailLogRequest } from "../../../../lib/email-log"
import { readEmailLog, readEmailLogPage } from "../../../../lib/email-log-db"
import { dispatchMailer } from "../../../../lib/email-sender"
import { testLine } from "../../../../lib/line-notify"
import { currentLineTestIdentity, lineTestMode } from "../../../../lib/line-test-db"
import { canUseRosterDrafts, rosterSessionHash } from "../../../../lib/roster-db"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/** 立即檢查 stops sending after this long, as the schedule does, so every claimed email is reported in time. */
const sendBudgetMs = 45_000

/** 發信紀錄: reload, a page of messages, 立即檢查, which runs the same check as the schedule, or LINE samples to oneself. */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!canUseRosterDrafts(mode)) return NextResponse.json({}, { status: 404 })

  const headers = { "Cache-Control": "no-store" }
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  const origin = `${protocol}//${request.headers.get("host")}`
  if (request.headers.get("origin") !== origin) {
    return NextResponse.json({ error: "無法從這個來源讀取發信紀錄。" }, { status: 403, headers })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "發信紀錄的資料格式有誤。" }, { status: 415, headers })
  }

  const identity = await currentLineTestIdentity(mode)
  if (!identity) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  if (identity.employee.role !== "admin") {
    return NextResponse.json({ error: "此功能限系統管理者使用。" }, { status: 403, headers })
  }

  const input = parseEmailLogRequest(await request.json().catch(() => null))
  if (!input) return NextResponse.json({ error: "請重新選擇篩選條件。" }, { status: 400, headers })

  if (input.action === "log" || input.action === "messages") {
    const result = input.action === "log" ? await readEmailLog(mode, input.status)
      : await readEmailLogPage(mode, input.status, input.before)
    return NextResponse.json(result, { status: "status" in result ? result.status : 200, headers })
  }

  // Only production and a developer's machine send; the database checks that the actual sign-in is a system administrator.
  if (mode !== "cloud-pilot" && mode !== "local") {
    return NextResponse.json({ error: input.action === "check" ? "這個環境不提供立即檢查。" : "這個環境不能傳送 LINE 測試訊息。" }, { status: 409, headers })
  }
  const login = await rosterSessionHash(mode)
  if (!login) return NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  if (input.action === "lineTest") {
    try {
      const result = await testLine(mode, origin, login)
      return "status" in result ? NextResponse.json({ error: result.error }, { status: result.status, headers })
        : NextResponse.json(result, { headers })
    } catch {
      return NextResponse.json({ error: "無法確認測試訊息是否已傳出，請先查看 LINE。" }, { status: 503, headers })
    }
  }
  try {
    const result = await runEmailDispatch(dispatchStore(mode, login), dispatchMailer(mode, origin), origin,
      () => new Date(), sendBudgetMs)
    if ("status" in result) return NextResponse.json({ error: result.error }, { status: result.status, headers })
    console.info("Email check (立即檢查)", JSON.stringify(result))
    return NextResponse.json(result, { headers })
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : ""
    console.error(`Email check (立即檢查) could not finish${code}`)
    return NextResponse.json({ error: "這次檢查沒有完成，請稍後再試。" }, { status: 503, headers })
  }
}
