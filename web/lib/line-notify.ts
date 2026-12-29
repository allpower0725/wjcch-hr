import "server-only"

import { after } from "next/server"
import { callDispatch } from "./email-dispatch-db"
import { lineChannel } from "./line-api"
import { notifyRecipients, runLineDispatch, sendLineSamples, type LineBegin, type LineFailure, type LineStore, type LineSummary,
  type LineTrigger } from "./line-dispatch"
import type { LineTestMode } from "./line-test-db"

type Mode = "cloud-pilot" | "local"

/** The channel, who may be told and where the buttons lead; null while any of them is not set, and then nothing is sent. */
function lineSetup(origin: string) {
  const token = process.env.LINE_MESSAGING_ACCESS_TOKEN?.trim()
  const liffId = process.env.LINE_LIFF_ID?.trim()
  const recipients = notifyRecipients(process.env.LINE_NOTIFY_RECIPIENTS)
  if (!token || !liffId || recipients === undefined) return null
  // A developer's machine can answer for LINE itself; production always asks LINE.
  const api = process.env.VERCEL !== "1" && process.env.LINE_MESSAGING_API_ORIGIN?.trim() || undefined
  return { line: lineChannel(token, api), recipients, site: { origin, liffId } }
}

function lineStore(mode: Mode, trigger: LineTrigger, recipients: string[] | null): LineStore {
  return {
    begin: (failure) => callDispatch<LineBegin>(mode, "SELECT hr.line_dispatch_begin($1::text, $2::text[], $3::text) AS body",
      [trigger, recipients, failure]),
    finish: (runId, results) => callDispatch<LineSummary | LineFailure>(mode,
      "SELECT hr.line_dispatch_finish($1::bigint, $2::jsonb) AS body", [runId, JSON.stringify(results)]),
  }
}

/** One LINE check. It never throws: neither the emails nor the operation it follows depend on it. */
export async function checkLine(mode: Mode, origin: string, trigger: LineTrigger) {
  const setup = lineSetup(origin)
  if (!setup) return
  try {
    const result = await runLineDispatch(lineStore(mode, trigger, setup.recipients), setup.line, setup.site)
    if ("status" in result || result.runId !== null) console.info(`LINE check (${trigger})`, JSON.stringify(result))
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : ""
    console.error(`LINE check (${trigger}) could not finish${code}`)
  }
}

/** After a request was sent or decided: once the answer is on its way, tells whoever it now waits on, and its sender. */
export function notifyByLine(mode: LineTestMode, request: { headers: Pick<Headers, "get"> }) {
  if (mode !== "cloud-pilot" && mode !== "local") return
  // The routes only write when this is the page's own origin.
  const origin = request.headers.get("origin")
  if (origin) after(() => checkLine(mode, origin, "action"))
}

/** 傳 LINE 測試訊息: every kind of card, made up, to the system administrator signed in. */
export async function testLine(mode: Mode, origin: string, login: Buffer): Promise<{ sent: true } | LineFailure> {
  const setup = lineSetup(origin)
  if (!setup) return { status: 409, error: "LINE 通知還沒有設定金鑰。" }
  const recipient = await callDispatch<{ to: string } | LineFailure>(mode, "SELECT hr.line_test_recipient($1::bytea) AS body", [login])
  return "status" in recipient ? recipient : sendLineSamples(setup.line, recipient.to, setup.site)
}
