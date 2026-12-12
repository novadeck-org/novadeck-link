// SPDX-License-Identifier: GPL-3.0-or-later
// The host's long-term keys, its slot and knock, and the admission header (contract 1 §1.2, §1.4).

import { ed25519 } from "@noble/curves/ed25519.js"
import { sha256 } from "@noble/hashes/sha2.js"

import { b64u, base32, concat, random, u16, u32, utf8, type Bytes } from "../bytes.ts"
import { generateKeyPair } from "../noise.ts"

export type KeyPair = { readonly secretKey: Uint8Array; readonly publicKey: Uint8Array }

/** Ed25519; the secret key is the 32-byte seed. */
export const generateSlotKey = (): KeyPair => {
  const secretKey = ed25519.utils.randomSecretKey()
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) }
}

/** X25519, the host's end-to-end identity that the guest pins. */
export const generateHostKey = (): KeyPair => generateKeyPair()

export const slotOf = (slotPublicKey: Uint8Array): string => base32(sha256(slotPublicKey)).slice(0, 26)

export const knockOf = (hostPublicKey: Uint8Array): Bytes =>
  sha256(concat(utf8("novadeck-tunnel knock"), hostPublicKey)) as Bytes

export type AdmissionOptions = {
  readonly protocol?: "r1" | "r2"
  readonly slotKey: Uint8Array | KeyPair
  readonly hostPublicKey: Uint8Array
  readonly origin: string
  readonly instance: Uint8Array
  readonly minute: number
  readonly secret?: Uint8Array | string
  readonly rebind?: { readonly expected: string | null }
  readonly nonce?: Uint8Array
}

const exact = (name: string, bytes: Uint8Array, length: number): void => {
  if (bytes.length !== length) throw new TypeError(`${name} must be ${length} bytes`)
}

/** The signed format byte follows the control path. Existing callers use r1. */
export const admissionHeader = (options: AdmissionOptions): string => {
  if (options.protocol !== undefined && options.protocol !== "r1" && options.protocol !== "r2") throw new TypeError("unknown relay protocol")
  const seed = options.slotKey instanceof Uint8Array ? options.slotKey : options.slotKey.secretKey
  exact("slot key", seed, 32)
  exact("host public key", options.hostPublicKey, 32)
  exact("instance", options.instance, 16)
  const nonce = options.nonce ?? random(16)
  exact("nonce", nonce, 16)
  if (!Number.isInteger(options.minute) || options.minute < 0 || options.minute > 0xffffffff) {
    throw new TypeError("minute must be a u32")
  }
  const slotPublic = ed25519.getPublicKey(seed)
  let rebind: Uint8Array = new Uint8Array(0)
  if (options.rebind) {
    const expected = options.rebind.expected === null ? new Uint8Array(0) : utf8(options.rebind.expected)
    if (expected.length !== 0 && !/^[a-z2-7]{26}$/.test(options.rebind.expected ?? "")) {
      throw new TypeError("expected slot must be 26 of [a-z2-7]")
    }
    rebind = concat(new Uint8Array([expected.length]), expected)
  }
  const signed = concat(
    new Uint8Array([options.protocol === "r2" ? 0x02 : 0x01, options.rebind ? 0x01 : 0x00]),
    slotPublic,
    u32(options.minute),
    nonce,
    options.instance,
    knockOf(options.hostPublicKey),
    rebind,
  )
  const origin = utf8(options.origin)
  const signature = ed25519.sign(concat(utf8("novadeck-tunnel admit"), u16(origin.length), origin, signed), seed)
  const secret = options.secret === undefined ? new Uint8Array(0) : typeof options.secret === "string" ? utf8(options.secret) : options.secret
  if (secret.length > 0xffff) throw new TypeError("secret too long")
  const header = b64u(concat(signed, signature, u16(secret.length), secret))
  if (header.length > 1024) throw new TypeError("admission header over 1024 characters")
  return header
}
