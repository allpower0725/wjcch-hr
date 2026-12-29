import { NextRequest, NextResponse } from "next/server"
import { notifyByLine } from "../../../lib/line-notify"
import { lineTestMode } from "../../../lib/line-test-db"
import { parseProfilePost } from "../../../lib/profile-change"
import { changeMyProfile } from "../../../lib/profile-db"
import { isRosterMode } from "../../../lib/roster-db"

/**
 * Sends or withdraws a 個人資料 request as the person signed in; the database checks the rules and the sign-in again.
 * An identity switch never applies here, since the request changes the signed-in person's own record.
 */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源處理個人資料申請。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "個人資料申請格式有誤。" }, { status: 415 })
  }
  const operation = parseProfilePost(await request.json().catch(() => null))
  if (!operation) return NextResponse.json({ error: "申請資料的格式有誤，請重新載入後再試。" }, { status: 400 })
  try {
    const result = await changeMyProfile(mode, operation)
    if (!("error" in result)) {
      notifyByLine(mode, request)
      return NextResponse.json(result)
    }
    const { status, ...failure } = result
    return NextResponse.json(failure, { status })
  } catch {
    return NextResponse.json({ error: "無法確認申請是否已送出，請重新載入查看後再試。" }, { status: 503 })
  }
}
