// SPDX-License-Identifier: GPL-3.0-or-later
// What the device key signs (design §2), the wire token, and checking a P-256 signature.

import { p256 } from "@noble/curves/nist.js"
import { sha256 } from "@noble/hashes/sha2.js"

import { b64u, concat, fromB64u, utf8, type Bytes } from "./bytes.ts"

export const publicKeyLength = 65
export const signatureLength = 64
export const hashLength = 32

export const wireMessage = (handshakeHash: Uint8Array, replaces?: Uint8Array): Bytes =>
  concat(utf8("wire"), handshakeHash, replaces ?? new Uint8Array(0))
export const bootstrapMessage = (handshakeHash: Uint8Array): Bytes => concat(utf8("bootstrap"), handshakeHash)
export const againMessage = (nonce: Uint8Array, handshakeHash: Uint8Array): Bytes =>
  concat(utf8("again"), nonce, handshakeHash)
export const signInMessage = (handshakeHash: Uint8Array): Bytes => concat(utf8("sign-in"), handshakeHash)
export const replacesMessage = (newPublicKey: Uint8Array, handshakeHash: Uint8Array): Bytes =>
  concat(utf8("replaces"), newPublicKey, handshakeHash)

/** A device id: base64url of the first 16 bytes of SHA-256 of the 65-byte SEC1 public key. */
export const deviceIdOf = (publicKey: Uint8Array): string => b64u(sha256(publicKey).subarray(0, 16))

export const isDeviceId = (id: string): boolean => /^[A-Za-z0-9_-]{22}$/.test(id) && fromB64u(id)?.length === 16

/** ECDSA P-256 over SHA-256, P1363 (r || s) signature, as WebCrypto makes it. High-S signatures
 *  are accepted: WebCrypto doesn't normalise them. */
export const verifyP256 = (publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): boolean => {
  if (publicKey.length !== publicKeyLength || publicKey[0] !== 0x04) return false
  if (signature.length !== signatureLength) return false
  try {
    return p256.verify(signature, message, publicKey, { lowS: false, prehash: true })
  } catch {
    return false
  }
}

export type TokenParts = { readonly deviceId: string; readonly signature: Bytes; readonly replaces?: Bytes }

/** `k1.<device id>.<signature>[.<replaces>]`. */
export const encodeToken = (parts: TokenParts): string =>
  ["k1", parts.deviceId, b64u(parts.signature), ...(parts.replaces ? [b64u(parts.replaces)] : [])].join(".")

export const parseToken = (token: string): TokenParts | null => {
  if (typeof token !== "string" || token.length > 200) return null
  const parts = token.split(".")
  if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== "k1") return null
  const [, deviceId, sig, replaces] = parts
  if (deviceId === undefined || !isDeviceId(deviceId)) return null
  const signature = fromB64u(sig ?? "")
  if (signature === null || signature.length !== signatureLength) return null
  if (replaces === undefined) return { deviceId, signature }
  const hash = fromB64u(replaces)
  if (hash === null || hash.length !== hashLength) return null
  return { deviceId, signature, replaces: hash }
}
