import { NextRequest, NextResponse } from "next/server"
import { parseHomeLayoutPost } from "../../../lib/home-layout"
import { saveHomeLayout } from "../../../lib/home-layout-db"
import { lineTestMode } from "../../../lib/line-test-db"
import { isRosterMode } from "../../../lib/roster-db"

/** Saves the signed-in person's order of one home page section. It follows the actual sign-in, never an identity switch. */
export async function POST(request: NextRequest) {
  const mode = lineTestMode(request.headers)
  if (!isRosterMode(mode)) return NextResponse.json({}, { status: 404 })
  const protocol = mode === "local" ? request.nextUrl.protocol : "https:"
  if (request.headers.get("origin") !== protocol + "//" + request.headers.get("host")) {
    return NextResponse.json({ error: "無法從這個來源儲存首頁順序。" }, { status: 403 })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "首頁順序的格式有誤。" }, { status: 415 })
  }
  const post = parseHomeLayoutPost(await request.json().catch(() => null))
  if (!post) return NextResponse.json({ error: "首頁順序的格式有誤。" }, { status: 400 })
  try {
    const result = await saveHomeLayout(mode, post.section, post.slugs)
    if (!("error" in result)) return NextResponse.json(result)
    const { status, ...failure } = result
    return NextResponse.json(failure, { status })
  } catch {
    return NextResponse.json({ error: "暫時無法儲存首頁順序。" }, { status: 503 })
  }
}
