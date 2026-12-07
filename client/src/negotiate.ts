// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.1: version negotiation in the clear, and the prologue that binds it.

import { framed, readU16, u16, utf8, type Bytes } from "./bytes.ts"

export const OFFER = 0x01
export const SELECTION = 0x02
const maxVersions = 31 // 2 + 2 × 31 = 64 bytes

export const encodeOffer = (versions: readonly number[]): Bytes => {
  if (versions.length === 0 || versions.length > maxVersions) throw new Error("bad offer")
  const out = new Uint8Array(2 + versions.length * 2)
  out[0] = OFFER
  out[1] = versions.length
  versions.forEach((v, i) => out.set(u16(v), 2 + i * 2))
  return out
}

export const decodeOffer = (bytes: Uint8Array): number[] | null => {
  if (bytes.length < 4 || bytes.length > 64 || bytes[0] !== OFFER) return null
  const count = bytes[1]!
  if (count === 0 || bytes.length !== 2 + count * 2) return null
  const out: number[] = []
  for (let i = 0; i < count; i++) out.push(readU16(bytes, 2 + i * 2))
  return out
}

export const encodeSelection = (version: number): Bytes => {
  const out = new Uint8Array(3)
  out[0] = SELECTION
  out.set(u16(version), 1)
  return out
}

export const decodeSelection = (bytes: Uint8Array): number | null =>
  bytes.length === 3 && bytes[0] === SELECTION ? readU16(bytes, 1) : null

/** The host's pick: the highest offered version it speaks, at or above its oldest safe one. */
export const select = (
  offer: readonly number[],
  speaks: readonly number[],
  oldestSafe: number,
): { version: number } | { refuse: "update-page" | "update-host" } => {
  const common = offer.filter((v) => speaks.includes(v) && v >= oldestSafe)
  if (common.length > 0) return { version: Math.max(...common) }
  // Which side is behind: a page offering only versions below what the host still accepts
  // needs an update; otherwise the host does.
  return Math.max(...offer) < Math.max(oldestSafe, Math.min(...speaks)) ? { refuse: "update-page" } : { refuse: "update-host" }
}

/** The guest's check of the host's pick. */
export const acceptSelection = (
  selection: number,
  offered: readonly number[],
  oldestSafe: number,
): boolean => offered.includes(selection) && selection >= oldestSafe

/**
 * The origin's bytes in the prologue: its RFC 6454 ASCII serialization, exactly what a page's
 * `location.origin` gives (lowercase scheme and host, punycode, no default port, no slash). An
 * http(s) origin with nothing else in it serializes; anything else (a path, a query, credentials,
 * another scheme) is no origin: null.
 */
export const serializeOrigin = (input: string): string | null => {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") return null
  if (/[?#]/.test(input)) return null
  return url.origin
}

/** "novadeck-tunnel", the offer and the selection as sent, the slot, the slot's origin, each
 *  with a u16 length prefix. */
export const prologue = (offer: Uint8Array, selection: Uint8Array, slot: string, origin: string): Bytes =>
  framed(utf8("novadeck-tunnel"), offer, selection, utf8(slot), utf8(origin))
