// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import { verifySigned } from "../../src/shared/signed.ts"
import { boundaryEnvelope, envelope, frame, hash, maxEnvelopeBytes, policy, readVector, signedManifest } from "./fixture.mjs"

const check = (signed, rules) => verifySigned(signed, rules, [frame])

for (const mode of ["any", "release", ["probe-s-test-only"]]) {
  test(`${JSON.stringify(mode)} classifies signatures against its current keys`, async () => {
    const signed = await envelope()
    const rules = await policy(mode)
    assert.equal((await check(signed, rules)).signed, true)
    const unknownKey = { ...rules, keys: [] }
    const changed = { ...signed, signature: Buffer.alloc(64).toString("base64") }
    if (mode === "any") {
      assert.equal((await check(signed, unknownKey)).signed, false)
      assert.equal((await check(changed, rules)).signed, false)
    } else {
      await assert.rejects(() => check(signed, unknownKey), /policy/)
      await assert.rejects(() => check(changed, rules), /policy/)
    }
  })
}

test("any rejects malformed signatures and keeps all build checks for unknown keys", async () => {
  const signed = await envelope()
  const rules = { ...await policy("any"), keys: [] }
  for (const size of [0, 1, 63, 65]) {
    await assert.rejects(() => check({ ...signed, signature: Buffer.alloc(size).toString("base64") }, rules), /invalid/)
  }
  await assert.rejects(() => check({ ...signed, manifest: Buffer.from("{}\n").toString("base64") }, rules), /invalid/)
  await assert.rejects(() => check(signed, { ...rules, floor: "1.2.4" }), /policy/)
  await assert.rejects(() => check(signed, { ...rules, revoked: [hash(Buffer.from(signed.statement, "base64"))] }), /policy/)
  const manifest = JSON.parse(await readVector("build.manifest"))
  manifest.files[0].file = "../hidden"
  await assert.rejects(() => signedManifest(manifest).then(value => check(value, rules)), /invalid/)
})

test("any still counts unmatched signature bytes in the raw envelope bound", async () => {
  const rules = { ...await policy("any"), keys: [] }
  const signature = Buffer.alloc(64).toString("base64")
  const under = { ...await boundaryEnvelope(maxEnvelopeBytes - 64), signature }
  assert.equal((await check(under, rules)).signed, false)
  const over = { ...await boundaryEnvelope(maxEnvelopeBytes - 63), signature }
  await assert.rejects(() => check(over, rules), /invalid/)
})
