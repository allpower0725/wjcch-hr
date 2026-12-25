/** 閒置登出. The database decides when a sign-in ends (hr.line_login_identity); the page only warns and clears itself. */
export const idleMinutes = 30
export const idleWarningMinutes = 5
export const sessionHours = 4

/** Marks a request the page sent on its own, which is not the person contacting the server. */
export const backgroundHeader = { "X-HR-Background": "1" }
export const isBackgroundRequest = (headers: Pick<Headers, "get">) => headers.get("x-hr-background") === "1"

/** Seconds left before the sign-in ends for being idle, and at its 4-hour limit. */
export type SessionTimeLeft = { employeeNo: string; idle: number; session: number }
export type SessionEnd = "idle" | "session"

export function parseSessionTimeLeft(body: unknown): SessionTimeLeft | undefined {
  const { employeeNo, idle, session } = (body && typeof body === "object" ? body : {}) as Partial<SessionTimeLeft>
  if (typeof employeeNo === "string" && Number.isFinite(idle) && Number.isFinite(session)) {
    return { employeeNo, idle: Number(idle), session: Number(session) }
  }
}

/** Which limit comes first; contacting the server cannot put off the 4 hours. */
export function nextEnd({ idle, session }: Pick<SessionTimeLeft, "idle" | "session">): { seconds: number; by: SessionEnd } {
  return session <= idle ? { seconds: session, by: "session" } : { seconds: idle, by: "idle" }
}

export function countdown(seconds: number) {
  const left = Math.max(0, Math.ceil(seconds))
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
}
