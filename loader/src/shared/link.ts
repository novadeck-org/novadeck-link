// SPDX-License-Identifier: GPL-3.0-or-later
// The pairing link (design §1): `https://<slot>.<domain>/#t1.<host public key>.<sign-in code>`,
// or in single-origin mode the relay's own hostname with no slot in it.

/** What a `t1` link carries. */
export type Pairing = {
  /** The host's X25519 public key, base64url of its 32 bytes, as the link spells it. */
  readonly hostKey: string
  /** The sign-in code, as the link spells it; the host reads it. */
  readonly code: string
}

// 32 bytes in base64url with no padding is 43 characters, the last of which carries 4 bits.
const hostKeyShape = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/
// Novadeck's codes are 16 of Crockford's base32 letters; the host is the judge of a code, so
// this only keeps out what can't be one.
const codeShape = /^[0-9A-Za-z-]{4,64}$/

/** A slot: the first 26 characters of the lowercase base32 of its key's hash (design §1). */
export const slotShape = /^[a-z2-7]{26}$/

/** The pairing in a fragment (with or without its `#`), or none when it isn't a `t1` link. */
export const readFragment = (fragment: string): Pairing | undefined => {
  const text = fragment.startsWith("#") ? fragment.slice(1) : fragment
  const parts = text.split(".")
  if (parts.length !== 3 || parts[0] !== "t1") return undefined
  const [, hostKey, code] = parts as [string, string, string]
  if (!hostKeyShape.test(hostKey) || !codeShape.test(code)) return undefined
  return { hostKey, code }
}

/** What a pasted or scanned link says, checked against the page it's pasted into. */
export type ReadLink =
  | { readonly kind: "pairing"; readonly pairing: Pairing }
  /** A pairing link, but for another address: this page can't use it. */
  | { readonly kind: "elsewhere"; readonly origin: string }
  | { readonly kind: "not-a-link" }

/** Reads a link someone pasted or scanned, for the page at `origin`. */
export const readLink = (text: string, origin: string): ReadLink => {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    // A bare fragment works too, for someone who copied only that part.
    const pairing = readFragment(text.trim())
    return pairing ? { kind: "pairing", pairing } : { kind: "not-a-link" }
  }
  const pairing = readFragment(url.hash)
  if (!pairing) return { kind: "not-a-link" }
  if (url.origin !== origin) return { kind: "elsewhere", origin: url.origin }
  return { kind: "pairing", pairing }
}

/** The slot a per-slot origin's hostname names, or none for a single-origin relay. */
export const slotOfHost = (hostname: string): string | undefined => {
  const first = hostname.split(".")[0] ?? ""
  return slotShape.test(first) && hostname.includes(".") ? first : undefined
}
