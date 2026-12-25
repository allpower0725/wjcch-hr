// Phones, tablets and LINE's own browser are mostly one person's. Everything else, unknown browsers included, counts as a
// computer people share: LINE verifies them in full each time, and the sign-in ends with the browser.
const personalDevice = /Android|iPhone|iPad|iPod|Mobile|\bLine\/|\bLIFF\b/i

export function isSharedComputer(headers: Pick<Headers, "get">) {
  return !personalDevice.test(headers.get("user-agent") ?? "")
}

/** How long a sign-in cookie lasts: as given on a personal device, until the browser closes on a shared computer. */
export function cookieLife<T extends { expires: Date } | { maxAge: number }>(headers: Pick<Headers, "get">, life: T): T | object {
  return isSharedComputer(headers) ? {} : life
}
