// SPDX-License-Identifier: GPL-3.0-or-later
// Check the client against both relay admission formats.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { b64u, fromHex, hex } from "../src/bytes.ts"
import { admissionHeader, knockOf, slotOf } from "../src/host/keys.ts"
import { ed25519 } from "@noble/curves/ed25519.js"

const v = JSON.parse(readFileSync(new URL("./vectors/r1.json", import.meta.url), "utf8"))

test("slot and knock", () => {
  assert.equal(hex(ed25519.getPublicKey(fromHex(v.slotKeySeed))), v.slotPublicKey)
  assert.equal(slotOf(fromHex(v.slotPublicKey)), v.slot)
  assert.equal(hex(knockOf(fromHex(v.hostPublicKey))), v.knock)
  assert.equal(`knock ${b64u(knockOf(fromHex(v.hostPublicKey)))}`, v.knockMessage)
})

for (const protocol of ["r1", "r2"] as const) test(protocol + " admission headers", () => {
  const v = JSON.parse(readFileSync(new URL(`../../contract-tests/vectors/${protocol}.json`, import.meta.url), "utf8"))
  const verb = protocol === "r1" ? "knock" : "open"
  assert.equal(verb + " " + b64u(knockOf(fromHex(v.hostPublicKey))), v.knockMessage)
  assert.ok(v.admissions.length >= 4)
  for (const a of v.admissions) {
    const header = admissionHeader({
      protocol,
      slotKey: fromHex(v.slotKeySeed),
      hostPublicKey: fromHex(v.hostPublicKey),
      origin: a.origin,
      instance: fromHex(a.instance),
      minute: a.minute,
      nonce: fromHex(a.nonce),
      ...(a.secret !== "" && { secret: a.secret }),
      ...(a.rebind !== null && { rebind: { expected: a.rebind === "" ? null : a.rebind } }),
    })
    assert.equal(header, a.header, a.name)
    assert.equal(header.length, a.headerLength, a.name)
  }
})

test("a header over 1024 characters is refused", () => {
  assert.throws(() =>
    admissionHeader({
      slotKey: fromHex(v.slotKeySeed),
      hostPublicKey: fromHex(v.hostPublicKey),
      origin: "https://x.example",
      instance: new Uint8Array(16),
      minute: 1,
      secret: "s".repeat(700),
    }),
  )
})

test("r2 signs format 2, preserving the r1 fields including rebind and secret", () => {
  for (const a of v.admissions) {
    const signed = fromHex(a.signed)
    const offset = Buffer.byteLength("novadeck-tunnel admit") + 2 + Buffer.byteLength(a.origin)
    signed[offset] = 2
    const expected = fromHex(a.bytes)
    expected[0] = 2
    expected.set(ed25519.sign(signed, fromHex(v.slotKeySeed)), signed.length - offset)
    const options = {
      slotKey: fromHex(v.slotKeySeed), hostPublicKey: fromHex(v.hostPublicKey),
      origin: a.origin, instance: fromHex(a.instance), minute: a.minute, nonce: fromHex(a.nonce),
      secret: a.secret, ...(a.rebind !== null && { rebind: { expected: a.rebind || null } }),
    }
    assert.equal(admissionHeader({ ...options, protocol: "r1" }), a.header)
    assert.equal(admissionHeader({ ...options, protocol: "r2" }), b64u(expected))
    assert.throws(() => admissionHeader({ ...options, protocol: "r3" as "r1" }))
  }
})
