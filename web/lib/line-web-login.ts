import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

/** What a computer's LINE sign-in keeps in the browser until LINE sends the person back. */
export type LineWebLogin = { state: string; nonce: string; verifier: string; returnTo: string }

export const lineWebLoginMinutes = 10
export const lineWebCallbackPath = "/api/line/callback"
const secret = /^[A-Za-z0-9_-]{43}$/

export function newLineWebLogin(returnTo: string): LineWebLogin {
  const [state, nonce, verifier] = Array.from({ length: 3 }, () => randomBytes(32).toString("base64url"))
  return { state, nonce, verifier, returnTo }
}

export function writeLineWebLogin({ state, nonce, verifier, returnTo }: LineWebLogin) {
  return [state, nonce, verifier, Buffer.from(returnTo).toString("base64url")].join(".")
}

export function readLineWebLogin(value: string | undefined): LineWebLogin | undefined {
  const [state, nonce, verifier, returnTo, ...rest] = value?.split(".") ?? []
  if (rest.length || returnTo === undefined || ![state, nonce, verifier].every((part) => secret.test(part))) return
  return { state, nonce, verifier, returnTo: Buffer.from(returnTo, "base64url").toString() }
}

export function sameLineState(login: LineWebLogin, state: string | null) {
  return state !== null && secret.test(state) && timingSafeEqual(Buffer.from(state), Buffer.from(login.state))
}

/**
 * prompt=login has LINE verify the person even where it still remembers someone, which its LIFF sign-in cannot do. The QR
 * code comes first, so nobody types a password on a shared computer.
 */
export function lineAuthorizeUrl(login: LineWebLogin, channelId: string, redirectUri: string) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: channelId,
    redirect_uri: redirectUri,
    state: login.state,
    nonce: login.nonce,
    scope: "openid profile",
    prompt: "login",
    initial_amr_display: "lineqr",
    ui_locales: "zh-TW",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(login.verifier).digest("base64url"),
  })
  return `https://access.line.me/oauth2/v2.1/authorize?${params}`
}

/** Whether LINE let the person in on a sign-in it remembered. The address could have been edited to ask for that. */
export function reusedLineSignIn(amr: unknown) {
  return Array.isArray(amr) && (amr.includes("linesso") || amr.includes("lineautologin"))
}

const problems = {
  cancelled: "尚未完成 LINE 驗證，請重新驗證。",
  expired: "這次 LINE 驗證已逾時，請重新驗證。",
  reused: "共用電腦每次登入都要重新驗證，請以 QR Code 或電子郵件登入 LINE。",
  unavailable: "暫時無法完成 LINE 驗證，請稍後重試。",
  "not-configured": "電腦登入尚未完成設定，請洽資訊單位。",
} as const
export type LineWebProblem = keyof typeof problems

export function lineWebProblem(code: unknown) {
  return typeof code === "string" && Object.hasOwn(problems, code) ? problems[code as LineWebProblem] : undefined
}
