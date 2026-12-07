// SPDX-License-Identifier: GPL-3.0-or-later
// The admission header, slot and knock against contract 1's vectors (contract-tests/vectors/r1.json,
// copied from the relay branch).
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

test("admission headers", () => {
  assert.ok(v.admissions.length >= 4)
  for (const a of v.admissions) {
    const header = admissionHeader({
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
