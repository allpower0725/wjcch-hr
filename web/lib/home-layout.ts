/** 首頁排序: each person's own order of the service cards in the two home page sections. */
export const homeSections = ["personal", "management"] as const
export type HomeSection = (typeof homeSections)[number]
export type HomeLayout = Partial<Record<HomeSection, string[]>>

export const homeLayoutLimit = 30
const slugPattern = /^[a-z0-9]+(?:[/-][a-z0-9]+)*$/

/** 1 to 30 distinct feature codes, the shape hr.my_home_layout_save accepts. */
export function isHomeSlugList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= homeLayoutLimit
    && value.every((slug) => typeof slug === "string" && slug.length <= 64 && slugPattern.test(slug))
    && new Set(value).size === value.length
}

export function isHomeSection(value: unknown): value is HomeSection {
  return homeSections.includes(value as HomeSection)
}

export function parseHomeLayoutPost(body: unknown): { section: HomeSection; slugs: string[] } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  const { section, slugs, ...rest } = body as Record<string, unknown>
  if (Object.keys(rest).length || !isHomeSection(section) || !isHomeSlugList(slugs)) return
  return { section, slugs }
}

/** The saved layout as the database returns it; anything malformed counts as no saved order. */
export function parseHomeLayout(value: unknown): HomeLayout {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const layout: HomeLayout = {}
  for (const section of homeSections) {
    const slugs = (value as Record<string, unknown>)[section]
    if (isHomeSlugList(slugs)) layout[section] = slugs
  }
  return layout
}

/** The cards someone may see, saved ones first in their saved order, then the rest in the default order. */
export function orderBySaved(slugs: readonly string[], saved: readonly string[] | undefined) {
  const visible = new Set(slugs)
  const ranked = (saved ?? []).filter((slug) => visible.has(slug))
  const placed = new Set(ranked)
  return [...ranked, ...slugs.filter((slug) => !placed.has(slug))]
}

/**
 * What to save after a move: the order shown, then the saved codes this person cannot see right now (an identity
 * switch shows someone else's cards), so their order is still remembered when they come back.
 */
export function orderToSave(shown: readonly string[], saved: readonly string[] | undefined) {
  const visible = new Set(shown)
  return [...shown, ...(saved ?? []).filter((slug) => !visible.has(slug))].slice(0, homeLayoutLimit)
}
