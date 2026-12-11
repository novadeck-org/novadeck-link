// SPDX-License-Identifier: GPL-3.0-or-later
/** Convert the canonical DER sequence OpenSSL emits to a WebCrypto P-256 signature. */
export const derToP1363 = (der) => {
  if (!(der instanceof Uint8Array) || der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2)
    throw new Error("Invalid P-256 DER sequence")
  const result = new Uint8Array(64)
  let at = 2
  for (const offset of [0, 32]) {
    if (der[at++] !== 0x02) throw new Error("Invalid DER integer")
    const length = der[at++]
    if (length === undefined || length === 0 || length > 33 || at + length > der.length)
      throw new Error("Invalid DER integer length")
    const integer = der.subarray(at, at + length)
    at += length
    if (integer[0] & 0x80) throw new Error("Negative DER integer")
    if (length > 1 && integer[0] === 0 && !(integer[1] & 0x80)) throw new Error("Noncanonical DER integer")
    const value = integer[0] === 0 ? integer.subarray(1) : integer
    if (value.length > 32 || value.every((byte) => byte === 0)) throw new Error("Invalid P-256 integer")
    result.set(value, offset + 32 - value.length)
  }
  if (at !== der.length) throw new Error("Trailing DER bytes")
  return result
}
