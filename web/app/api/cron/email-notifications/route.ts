import { createHash, timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { runEmailDispatch, type Mailer } from "../../../../lib/email-dispatch"
import { dispatchStore } from "../../../../lib/email-dispatch-db"
import { dispatchMailer } from "../../../../lib/email-sender"
import { checkLine } from "../../../../lib/line-notify"
import { localLineTestEnabled } from "../../../../lib/line-test-db"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/** Sending stops after this long so every claimed email is reported before the function's 60 seconds run out. */
const sendBudgetMs = 45_000
const noStore = { "Cache-Control": "no-store" }

type Target = { mode: "cloud-pilot" | "local"; origin: string; mailer: () => Mailer }

/** Production checks the hospital's database and sends by Gmail; a developer's machine checks the test database. */
function target(request: NextRequest): Target | null {
  const host = process.env.HR_LINE_PILOT_HOST?.trim()
  if (process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production" && host
    && process.env.HR_LINE_PILOT_DATABASE_URL && process.env.HR_LINE_PILOT_DATABASE_CA) {
    const origin = `https://${host}`
    return { mode: "cloud-pilot", origin, mailer: () => dispatchMailer("cloud-pilot", origin) }
  }
  if (localLineTestEnabled(request.headers.get("host"))) {
    const origin = request.nextUrl.origin
    return { mode: "local", origin, mailer: () => dispatchMailer("local", origin) }
  }
  return null
}

const digest = (value: string) => createHash("sha256").update(value).digest()

function authorized(header: string | null) {
  const secret = process.env.CRON_SECRET
  if (!secret || !header) return false
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`))
}

/**
 * The hourly check Vercel Schedules calls: claims what is waiting on each person and emails them once, and at the same time
 * sends in LINE what was missed or failed after the operations. Neither waits for the other or fails with it.
 */
export async function GET(request: NextRequest) {
  const place = target(request)
  if (!place) return NextResponse.json({}, { status: 404, headers: noStore })
  if (!authorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "未授權。" }, { status: 401, headers: noStore })
  }
  const line = checkLine(place.mode, place.origin, "schedule")
  try {
    const result = await runEmailDispatch(dispatchStore(place.mode, null), place.mailer(), place.origin,
      () => new Date(), sendBudgetMs)
    if ("status" in result) return NextResponse.json({ error: result.error }, { status: result.status, headers: noStore })
    console.info("Email check", JSON.stringify(result))
    return NextResponse.json(result, { headers: noStore })
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : ""
    console.error(`Email check could not finish${code}`)
    return NextResponse.json({ error: "這次檢查沒有完成，下一次檢查會再處理。" }, { status: 503, headers: noStore })
  } finally {
    await line
  }
}
