import "server-only"

import { queryCloudPilotLong } from "./cloud-pilot-db"
import type { DispatchBegin, DispatchFailure, DispatchResult, DispatchStore, DispatchSummary } from "./email-dispatch"
import { rosterPool } from "./roster-db"

/** Begin works out everything waiting across the hospital; give it longer than the pages' 5 seconds. */
const beginSeconds = 30

type Row<T> = { body: T }

/** Runs one of the notification functions, for email or LINE. */
export async function callDispatch<T>(mode: "cloud-pilot" | "local", sql: string, params: unknown[]): Promise<T> {
  if (mode === "cloud-pilot") {
    const row = await queryCloudPilotLong<Row<T>>(sql, params, beginSeconds)
    if (!row) throw new Error("The check returned nothing")
    return row.body
  }
  // The local pool opens read-only sessions, so the check asks for a read-write transaction.
  const db = await rosterPool("local").connect()
  try {
    await db.query("BEGIN READ WRITE")
    await db.query("SELECT set_config('statement_timeout', $1, true)", [`${beginSeconds}s`])
    const { rows: [row] } = await db.query<Row<T>>(sql, params)
    await db.query("COMMIT")
    if (!row) throw new Error("The check returned nothing")
    return row.body
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    db.release()
  }
}

/** hr.email_dispatch_begin and hr.email_dispatch_finish; `login` is the administrator's sign-in for 立即檢查, else null. */
export function dispatchStore(mode: "cloud-pilot" | "local", login: Buffer | null): DispatchStore {
  return {
    begin: (failure) => callDispatch<DispatchBegin>(mode, "SELECT hr.email_dispatch_begin($1::bytea, $2::text) AS body", [login, failure]),
    finish: (runId, results) => callDispatch<DispatchSummary | DispatchFailure>(mode,
      "SELECT hr.email_dispatch_finish($1::bigint, $2::jsonb) AS body", [runId, JSON.stringify(results)]),
  }
}
