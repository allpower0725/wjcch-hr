import { randomUUID } from "node:crypto"
import { LineError, type LineChannel } from "./line-dispatch"

const timeoutMs = 10_000

/** LINE's Messaging API with the channel's access token. https://developers.line.biz/en/reference/messaging-api/ */
export function lineChannel(token: string, origin = "https://api.line.me", request: typeof fetch = fetch): LineChannel {
  async function call(path: string, init: RequestInit = {}) {
    try {
      return await request(`${origin}/v2/bot${path}`, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${token}`, ...init.headers } })
    } catch {
      throw new LineError(0)
    }
  }
  async function read<T>(path: string): Promise<T> {
    const response = await call(path)
    if (!response.ok) throw new LineError(response.status)
    return await response.json() as T
  }
  return {
    async remaining() {
      const [quota, used] = await Promise.all([read<{ type: string; value?: number }>("/message/quota"),
        read<{ totalUsage: number }>("/message/quota/consumption")])
      return quota.type === "limited" ? (quota.value ?? 0) - used.totalUsage : Infinity
    },
    async isFriend(to) {
      const response = await call(`/profile/${encodeURIComponent(to)}`)
      if (response.status === 404) return false
      if (!response.ok) throw new LineError(response.status)
      return true
    },
    async push(to, messages) {
      // With the same retry key LINE sends a message once, however often it is asked.
      const init = { method: "POST", body: JSON.stringify({ to, messages }),
        headers: { "Content-Type": "application/json", "X-Line-Retry-Key": randomUUID() } }
      let response: Response | undefined
      try { response = await call("/message/push", init) } catch { /* no answer: asked again below */ }
      if (!response || response.status >= 500) response = await call("/message/push", init)
      if (response.status === 409) return response.headers.get("x-line-accepted-request-id")
      if (!response.ok) throw new LineError(response.status)
      return response.headers.get("x-line-request-id")
    },
  }
}
