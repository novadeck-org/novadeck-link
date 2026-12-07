// SPDX-License-Identifier: GPL-3.0-or-later
// The Content Security Policy an HTML page sets in its own meta tag, read the way Novadeck's
// runner reads it in `servePage` (backend/runner/src/page.ts): in its head, outside comments,
// where the browser reads one. The service worker refuses a build whose pages don't say one, and
// the relay copies a viewer frame's into its header, as `servePage` does.

const metaTag = /<meta\b[^>]*>/gi

// Its attributes in either order; an attribute's name stands after a space, so `data-content` is
// no `content`. Quoted values only, as the runner reads them.
const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(2).find(Boolean)

const decoded = (text: string): string =>
  text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")

export const pagePolicy = (html: string): string | undefined => {
  const uncommented = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
  const head = uncommented.split(/<\/head\s*>|<body\b/i)[0]!
  for (const tag of head.match(metaTag) ?? []) {
    const equiv = attribute(tag, "http-equiv")
    if (equiv === undefined || decoded(equiv).toLowerCase() !== "content-security-policy") continue
    const content = attribute(tag, "content")
    if (content === undefined) continue
    const policy = decoded(content).replace(/\s+/g, " ").trim()
    if (policy) return policy
  }
  return undefined
}
