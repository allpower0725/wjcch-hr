// The entry button opens LINE authorization right away. The marker lives only in that link, so a cancelled
// or abandoned LINE login returns to the plain /liff page instead of redirecting again.
const autoLoginParam = "start"
const autoLoginValue = "line"

export function liffEntryPath(returnTo: string, autoLogin = false) {
  const params = new URLSearchParams({ returnTo })
  if (autoLogin) params.set(autoLoginParam, autoLoginValue)
  return `/liff?${params}`
}

export function isLiffAutoLogin(value: unknown) {
  return value === autoLoginValue
}

export function withoutLiffAutoLogin(href: string) {
  const url = new URL(href)
  url.searchParams.delete(autoLoginParam)
  return url.href
}
