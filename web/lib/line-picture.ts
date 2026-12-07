/** The host LINE serves profile pictures from; the database accepts no other. */
const linePictureOrigin = "https://profile.line-scdn.net/"
const linePicturePath = /^[A-Za-z0-9._~/-]+$/
const linePictureLimit = 530

/**
 * The `picture` claim of a verified LINE ID token. Returns the URL to store, null when the account has no picture
 * (the stored one is cleared), or undefined when the claim is unusable (the stored one is kept).
 */
export function linePicture(claim: unknown): string | null | undefined {
  if (claim === undefined || claim === null) return null
  if (typeof claim !== "string" || claim.length > linePictureLimit || !claim.startsWith(linePictureOrigin)) return
  const path = claim.slice(linePictureOrigin.length)
  if (!linePicturePath.test(path) || path.includes("..")) return
  return claim
}
