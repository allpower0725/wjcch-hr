import "server-only"

export type LineClaims = { sub: string; picture?: unknown; nonce?: unknown; amr?: unknown }

/** Has LINE verify an ID token issued to this channel: its claims, or the HTTP status to answer with. */
export async function verifyLineIdToken(idToken: string, channelId: string): Promise<LineClaims | 401 | 502> {
  try {
    const response = await fetch("https://api.line.me/oauth2/v2.1/verify", {
      method: "POST",
      body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    })
    if (response.status === 400 || response.status === 401) return 401
    if (!response.ok) return 502

    const claims = await response.json()
    const verified = claims?.iss === "https://access.line.me"
      && claims.aud === channelId
      && typeof claims.sub === "string" && !!claims.sub
      && typeof claims.exp === "number" && claims.exp > Date.now() / 1000
    return verified ? claims : 401
  } catch {
    return 502
  }
}

export const isLineUserId = (subject: string) => /^U[0-9a-fA-F]{32}$/.test(subject)
