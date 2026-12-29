import { featureForPath } from "./features"

// Only used to read a path; never a place anything is sent to.
const site = "https://hr.invalid"
const longest = 500

/** The page to open after signing in: a page of this site with what it was asked to show, or the home page. */
export function safeReturnPath(path: unknown) {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > longest || !URL.canParse(path, site)) return "/"
  const { origin, pathname, search } = new URL(path, site)
  return origin === site && featureForPath(pathname) ? pathname + search : "/"
}

/**
 * What /liff was opened for. A https://liff.line.me link arrives first with its query inside liff.state, before the LIFF
 * SDK puts it in the address, so both places are read.
 */
export function liffEntry(params: Record<string, string | string[] | undefined>) {
  const state = params["liff.state"]
  const packed = typeof state === "string" && state.startsWith("?") ? new URLSearchParams(state) : undefined
  return {
    returnTo: safeReturnPath(params.returnTo ?? packed?.get("returnTo")),
    start: params.start ?? packed?.get("start") ?? undefined,
  }
}
