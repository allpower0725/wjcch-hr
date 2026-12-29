import type { EmailItem } from "./email-notifications"
import { composeLineMessage, type LineMessage, type LineSite } from "./line-message"
import { lineSamples } from "./line-samples"

/** What the check needs from LINE's Messaging API; line-api.ts is the real one. */
export type LineChannel = {
  /** Messages left this month, or Infinity without a limit. Throws a LineError when LINE refuses the token. */
  remaining(): Promise<number>
  /** Whether the account can reach this person: false when they have not added it as a friend, or have blocked it. */
  isFriend(to: string): Promise<boolean>
  /** Sends up to five messages as one, and gives LINE's request id. */
  push(to: string, messages: LineMessage[]): Promise<string | null>
}

/** A refusal by LINE, by its HTTP status, or no answer at all (status 0). */
export class LineError extends Error {
  constructor(readonly status: number) { super(`LINE answered ${status}`) }
}

export type LineTrigger = "action" | "schedule"
export type LineFailure = { status: number; error: string }
export type LineBatch = { messageId: string; to: string; items: EmailItem[] }
export type LineBegin = { runId: string | null; found: number; failure: string | null; messages: LineBatch[] } | LineFailure
export type LineResult = { messageId: string; outcome: "sent" | "failed" | "unreachable" | "postponed"; headline: string
  requestId?: string | null; error?: string }
export type LineSummary = { runId: string | null; found: number; sent: number; failed: number; unreachable: number; failure: string | null }

/** hr.line_dispatch_begin and hr.line_dispatch_finish. */
export type LineStore = {
  begin(failure: string | null): Promise<LineBegin>
  finish(runId: string, results: LineResult[]): Promise<LineSummary | LineFailure>
}

export const notFriend = "未加官方帳號為好友，或已封鎖"
export const usedUp = "本月 LINE 訊息額度已用完"
export const outOfLineTime = "本次檢查時間不足，下次檢查再傳"

/** Why LINE could not be used, in words a system administrator can act on; never the token or a LINE id. */
export function lineFailure(error: unknown) {
  const status = error instanceof LineError ? error.status : 0
  if (status === 401 || status === 403) return `LINE 金鑰無效，請檢查 LINE_MESSAGING_ACCESS_TOKEN（${status}）`
  if (status === 429) return "LINE 暫時不接受更多訊息（429）"
  if (status === 0) return "無法連線到 LINE"
  return status >= 500 ? `LINE 暫時無法使用（${status}）` : `LINE 拒絕了這則訊息（${status}）`
}

/**
 * One check: makes sure LINE accepts the token and has messages left before anything is claimed, then sends each person
 * one message. Someone the account cannot reach is noted, not sent to. What is left when the time (`budgetMs`) or the
 * month's messages run out is put off without counting as an attempt.
 */
export async function runLineDispatch(store: LineStore, line: LineChannel, site: LineSite, now: () => number = Date.now,
  budgetMs = 45_000): Promise<LineSummary | LineFailure> {
  const deadline = now() + budgetMs
  let left = 0
  let failure: string | null = null
  try {
    left = await line.remaining()
    if (left <= 0) failure = usedUp
  } catch (error) {
    failure = lineFailure(error)
  }
  const begun = await store.begin(failure)
  if ("status" in begun) return begun
  if (begun.runId === null || begun.failure !== null) {
    return { runId: begun.runId, found: 0, sent: 0, failed: 0, unreachable: 0, failure: begun.failure }
  }

  const results: LineResult[] = []
  for (const { messageId, to, items } of begun.messages) {
    let headline = ""
    const done = (outcome: LineResult["outcome"], extra: Partial<LineResult> = {}) => results.push({ messageId, outcome, headline, ...extra })
    try {
      const message = composeLineMessage(items, site)
      headline = message.altText
      if (now() > deadline) done("postponed", { error: outOfLineTime })
      else if (left <= 0) done("postponed", { error: usedUp })
      else if (!await line.isFriend(to)) done("unreachable", { error: notFriend })
      else {
        const requestId = await line.push(to, [message])
        left -= 1
        done("sent", { requestId })
      }
    } catch (error) {
      done(error instanceof LineError && error.status === 429 ? "postponed" : "failed", { error: lineFailure(error) })
    }
  }
  // The messages are already out: try once more before leaving them to be counted as a failure and sent again.
  try {
    return await store.finish(begun.runId, results)
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return await store.finish(begun.runId, results)
  }
}

/** The samples as the two messages one push carries, since a message holds 12 cards at most. */
export function sampleMessages(site: LineSite): LineMessage[] {
  const samples = lineSamples()
  const waiting = samples.filter((item) => item.kind !== "progress")
  return [waiting, samples.filter((item) => item.kind === "progress")].map((items) => composeLineMessage(items, site))
}

/** Sends one of every card to the administrator who asked; counts as one message. */
export async function sendLineSamples(line: LineChannel, to: string, site: LineSite): Promise<{ sent: true } | LineFailure> {
  try {
    if (await line.remaining() <= 0) return { status: 409, error: `${usedUp}。` }
    if (!await line.isFriend(to)) return { status: 409, error: "您還沒有加官方帳號為好友，或已封鎖。" }
    await line.push(to, sampleMessages(site))
    return { sent: true }
  } catch (error) {
    return { status: 502, error: `${lineFailure(error)}。` }
  }
}

/** LINE_NOTIFY_RECIPIENTS: employee numbers, or `all` for everyone (null). Undefined, so off, when nothing is set. */
export function notifyRecipients(value: string | undefined): string[] | null | undefined {
  const names = (value ?? "").split(/[\s,，、]+/).filter(Boolean)
  if (!names.length) return undefined
  return names.length === 1 && names[0].toLowerCase() === "all" ? null : names
}
