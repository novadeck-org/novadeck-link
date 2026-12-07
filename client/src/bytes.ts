// SPDX-License-Identifier: GPL-3.0-or-later
// Byte helpers shared by both roles. Browser-safe: no Node built-ins.

export type Bytes = Uint8Array<ArrayBuffer>

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

export const utf8 = (text: string): Bytes => encoder.encode(text) as Bytes
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes)

export const concat = (...parts: readonly Uint8Array[]): Bytes => {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export const equal = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

/** A copy that owns a plain ArrayBuffer of exactly its length. */
export const own = (bytes: Uint8Array): Bytes => {
  const out = new Uint8Array(bytes.length)
  out.set(bytes)
  return out
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const lookup = new Int16Array(128).fill(-1)
for (let i = 0; i < alphabet.length; i++) lookup[alphabet.charCodeAt(i)] = i

/** base64url, RFC 4648 §5, without padding. */
export const b64u = (bytes: Uint8Array): string => {
  let out = ""
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]! + alphabet[n & 63]!
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i]! << 16
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]!
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8)
    out += alphabet[n >> 18]! + alphabet[(n >> 12) & 63]! + alphabet[(n >> 6) & 63]!
  }
  return out
}

/** Strict base64url decode: no padding, no other characters, canonical trailing bits. */
export const fromB64u = (text: string): Bytes | null => {
  if (text.length % 4 === 1) return null
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let bits = 0
  let value = 0
  let o = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const v = code < 128 ? lookup[code]! : -1
    if (v < 0) return null
    value = (value << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (value >> bits) & 0xff
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null
  return out
}

/** lowercase base32, RFC 4648 §6 alphabet, no padding. */
export const base32 = (bytes: Uint8Array): string => {
  const letters = "abcdefghijklmnopqrstuvwxyz234567"
  let out = ""
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += letters[(value >> bits) & 31]!
    }
    value &= (1 << bits) - 1
  }
  if (bits > 0) out += letters[(value << (5 - bits)) & 31]!
  return out
}

export const hex = (bytes: Uint8Array): string => {
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

export const fromHex = (text: string): Bytes => {
  if (text.length % 2 !== 0 || /[^0-9a-f]/i.test(text)) throw new Error("bad hex")
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return out
}

export const u16 = (n: number): Bytes => new Uint8Array([(n >> 8) & 0xff, n & 0xff])
export const u32 = (n: number): Bytes =>
  new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])

export const readU16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!
export const readU32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0

/** Length-prefixed (u16 BE) concatenation, as the prologue and signed messages use. */
export const framed = (...parts: readonly Uint8Array[]): Bytes => {
  const pieces: Uint8Array[] = []
  for (const part of parts) {
    if (part.length > 0xffff) throw new Error("field too long")
    pieces.push(u16(part.length), part)
  }
  return concat(...pieces)
}

export const random = (length: number): Bytes => {
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}
