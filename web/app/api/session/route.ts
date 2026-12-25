import { NextRequest, NextResponse } from "next/server"
import { lineTestMode, sessionTimeLeft } from "../../../lib/line-test-db"

const headers = { "Cache-Control": "no-store" }

async function timeLeft(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!mode || mode === "cloud") return NextResponse.json({}, { status: 404, headers })
  try {
    const left = await sessionTimeLeft(mode)
    return left ? NextResponse.json(left, { headers }) : NextResponse.json({ error: "請重新登入。" }, { status: 401, headers })
  } catch {
    return NextResponse.json({ error: "暫時無法確認登入狀態。" }, { status: 503, headers })
  }
}

/** How long the sign-in has left. The page asks on its own, marked as a background request, so asking keeps nobody signed in. */
export const GET = timeLeft

/** 繼續使用: the person contacts the server, which starts the 30 minutes again. */
export async function POST(request: NextRequest) {
  const protocol = lineTestMode(request.headers) === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== `${protocol}//${request.headers.get("host")}`) {
    return NextResponse.json({ error: "請從人資系統重新操作。" }, { status: 403, headers })
  }
  return timeLeft(request)
}
