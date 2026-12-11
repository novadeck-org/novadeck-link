// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { createPublicKey, verify } from "node:crypto"
import { test } from "node:test"
import { derToP1363 } from "./der.mjs"
import { readVector } from "./fixture.mjs"

const sequence = (...integers) => {
  const body = integers.flatMap((integer) => [0x02, integer.length, ...integer])
  return Uint8Array.from([0x30, body.length, ...body])
}

test("OpenSSL DER converts to the checked-in 64-byte WebCrypto signature", async () => {
  const signature = derToP1363(await readVector("build.sig.der"))
  assert.equal(signature.length, 64)
  assert.deepEqual(Buffer.from(signature), await readVector("build.sig"))
  const { jwk } = JSON.parse(await readVector("public-key.json"))
  assert.equal(verify("sha256", await readVector("build.statement"), {
    key: createPublicKey({ key: jwk, format: "jwk" }),
    dsaEncoding: "ieee-p1363",
  }, signature), true)
})

test("DER positive integers are padded to exactly 32 bytes", () => {
  const converted = derToP1363(sequence([1], [0, 0x80, ...Array(31).fill(0)]))
  assert.equal(converted[31], 1)
  assert.equal(converted[32], 0x80)
  assert.deepEqual(converted.subarray(0, 31), new Uint8Array(31))
})

test("malformed and noncanonical DER is refused", () => {
  const valid = sequence([1], [2])
  const malformed = [
    new Uint8Array(),
    Uint8Array.from([0x31, ...valid.subarray(1)]),
    Uint8Array.from([0x30, 0x81, ...valid.subarray(1)]),
    valid.subarray(0, valid.length - 1),
    Uint8Array.from([...valid, 0]),
    sequence([], [2]),
    sequence([0], [2]),
    sequence([0x80], [2]),
    sequence([0, 1], [2]),
    sequence([0, 0, 0x80], [2]),
    sequence([1, ...Array(32).fill(0)], [2]),
    sequence([1], [0x80]),
  ]
  for (const value of malformed) assert.throws(() => derToP1363(value), { message: /DER|P-256/ })
})
