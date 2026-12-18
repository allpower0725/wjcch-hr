import { composeEmail, failureReason, type ComposedEmail, type EmailBatch } from "./email-notifications"

/** Sends the composed emails: Gmail in production, or files in .local/email-outbox on a developer's machine. */
export type Mailer = {
  /** Checks the sign-in before anything is claimed. */
  verify(): Promise<void>
  /** Sends one email and gives the message id the server answered with. */
  send(to: string, email: ComposedEmail): Promise<string | null>
  close?(): void
}

export type DispatchFailure = { status: number; error: string }
export type DispatchBegin = { runId: string; found: number; noEmail: number; failure: string | null; messages: EmailBatch[] }
  | DispatchFailure
export type DispatchResult = { messageId: string; ok: true; subject: string; providerId: string | null }
  | { messageId: string; ok: false; subject: string; error: string }
export type DispatchSummary = { runId: string; found: number; sent: number; failed: number; noEmail: number; failure: string | null }

/** hr.email_dispatch_begin and hr.email_dispatch_finish. */
export type DispatchStore = {
  begin(failure: string | null): Promise<DispatchBegin>
  finish(runId: string, results: DispatchResult[]): Promise<DispatchSummary | DispatchFailure>
}

/** Why an email was left for the next check: the run had no time left to send it. */
export const outOfTime = "本次檢查時間不足，下次檢查再寄"

/**
 * One check: makes sure Gmail accepts the sign-in, claims what is waiting, sends each person's email in turn and records
 * how each went. A refused sign-in is recorded as a failed run without claiming anything; one email failing does not
 * stop the others. Once `budgetMs` has passed since the start, the rest are recorded as not sent, so the function never
 * stops with an email claimed but unreported, and the next check sends them.
 */
export async function runEmailDispatch(store: DispatchStore, mailer: Mailer, origin: string, now: () => Date,
  budgetMs = Infinity): Promise<DispatchSummary | DispatchFailure> {
  const deadline = now().getTime() + budgetMs
  try {
    try {
      await mailer.verify()
    } catch (error) {
      const failure = failureReason(error)
      const begun = await store.begin(failure)
      if ("status" in begun) return begun
      return { runId: begun.runId, found: 0, sent: 0, failed: 0, noEmail: 0, failure: begun.failure ?? failure }
    }

    const begun = await store.begin(null)
    if ("status" in begun) return begun
    const results: DispatchResult[] = []
    for (const batch of begun.messages) {
      let subject = ""
      try {
        const at = now()
        const email = composeEmail(batch, origin, at)
        subject = email.subject
        if (at.getTime() > deadline) {
          results.push({ messageId: batch.messageId, ok: false, subject, error: outOfTime })
          continue
        }
        const providerId = await mailer.send(batch.to, email)
        results.push({ messageId: batch.messageId, ok: true, subject, providerId })
      } catch (error) {
        results.push({ messageId: batch.messageId, ok: false, subject, error: failureReason(error) })
      }
    }
    // The emails are already out: try once more before leaving them to be counted as a failure and sent again.
    try {
      return await store.finish(begun.runId, results)
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return await store.finish(begun.runId, results)
    }
  } finally {
    mailer.close?.()
  }
}
