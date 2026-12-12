// SPDX-License-Identifier: GPL-3.0-or-later
// Channel 2, host → guest. Row zero is the authenticated host. Both sides check
// the whole view before sending it or making any part of it durable.
import { b64u, hex, readU16, utf8, type Bytes } from "./bytes.ts"
import { knockOf } from "./host/keys.ts"

export type Pin = { readonly hostKey: Uint8Array; readonly runnerId: string }
export type PinSet = { readonly add: readonly Pin[]; readonly drop: readonly Uint8Array[] }

export const pinsType = 7
export const maxLive = 65
export const maxDropped = 1024
export const hostId = (key: Uint8Array): string => b64u(knockOf(key))
export const isRunnerId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)

// X25519 normally masks bit 255 and accepts aliases modulo p. A pin must have
// one encoding. Reject u >= p and the five canonical low-order u coordinates.
const lowOrder = new Set([
  "00".repeat(32),
  "01" + "00".repeat(31),
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ec" + "ff".repeat(30) + "7f",
])

export const validHostKey = (key: Uint8Array): boolean =>
  key instanceof Uint8Array && key.length === 32 && key[31]! < 128 &&
  !(key[31] === 127 && key[0]! >= 237 && key.subarray(1, 31).every((b) => b === 255)) &&
  !lowOrder.has(hex(key))

const before = (a: Uint8Array, b: Uint8Array): boolean => {
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! < b[i]!
  return false
}

const counts = (n: number, d: number) => n >= 1 && n <= maxLive && d <= maxDropped

export const validPins = ({ add, drop }: PinSet): boolean => {
  if (!Array.isArray(add) || !Array.isArray(drop) || !counts(add.length, drop.length)) return false
  const runners = new Set<string>()
  const keys = new Set<string>()
  const take = (key: Uint8Array) => {
    if (!validHostKey(key)) return false
    const id = hostId(key)
    if (keys.has(id)) return false
    keys.add(id)
    return true
  }
  for (let i = 0; i < add.length; i++) {
    const { hostKey, runnerId } = add[i]!
    if (!isRunnerId(runnerId) || runners.has(runnerId) || !take(hostKey)) return false
    if (i > 1 && !before(add[i - 1]!.hostKey, hostKey)) return false
    runners.add(runnerId)
  }
  for (let i = 0; i < drop.length; i++) {
    if (!take(drop[i]!) || (i > 0 && !before(drop[i - 1]!, drop[i]!))) return false
  }
  return true
}

export const encodePins = (view: PinSet): Bytes => {
  if (!validPins(view)) throw new TypeError("invalid pins")
  const { add, drop } = view
  const bytes = new Uint8Array(4 + 68 * add.length + 32 * drop.length)
  bytes.set([pinsType, add.length, drop.length >>> 8, drop.length & 255])
  let at = 4
  for (const { hostKey, runnerId } of add) {
    bytes.set(hostKey, at)
    bytes.set(utf8(runnerId), at + 32)
    at += 68
  }
  for (const key of drop) {
    bytes.set(key, at)
    at += 32
  }
  return bytes
}

export const decodePins = (bytes: Bytes): PinSet | null => {
  if (bytes.length < 4 || bytes[0] !== pinsType) return null
  const n = bytes[1]!
  const d = readU16(bytes, 2)
  if (!counts(n, d) || bytes.length !== 4 + 68 * n + 32 * d) return null
  const add: Pin[] = []
  const drop: Bytes[] = []
  let at = 4
  for (let i = 0; i < n; i++, at += 68) {
    add.push({ hostKey: bytes.slice(at, at + 32), runnerId: String.fromCharCode(...bytes.subarray(at + 32, at + 68)) })
  }
  for (let i = 0; i < d; i++, at += 32) drop.push(bytes.slice(at, at + 32))
  return validPins({ add, drop }) ? { add, drop } : null
}
