/**
 * A message in two parts: what happened, and what follows from it or what to do about it. The first ends at the first full
 * stop, or before a 「，請…」 that asks for something; neither counts inside 「」 or （）. A single sentence loses its full stop.
 */
export function noticeParts(text: string): { lead: string; more: string } {
  const trimmed = text.trim()
  // 若…，請… is one thought: the condition means nothing without what to do.
  const conditional = /^[若如]/.test(trimmed)
  let depth = 0
  let end = trimmed.length
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index]
    if ("「『（(".includes(char)) depth += 1
    else if ("」』）)".includes(char)) depth = Math.max(0, depth - 1)
    else if (!depth && (char === "。" || (!conditional && /^，請(?!假)/.test(trimmed.slice(index, index + 3))))) {
      end = index
      break
    }
  }
  return { lead: trimmed.slice(0, end), more: withoutStop(trimmed.slice(end + 1).trim()) }
}

/** A single sentence without its full stop. Several keep theirs. */
export const withoutStop = (text: string) => text.indexOf("。") === text.length - 1 ? text.slice(0, -1) : text
