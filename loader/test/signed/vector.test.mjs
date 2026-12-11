// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import { checkFiles } from "../../src/shared/manifest.ts"
import { verifySigned } from "../../src/shared/signed.ts"
import { boundaryEnvelope, envelope, frame, hash, maxEnvelopeBytes, policy, readVector, signedManifest } from "./fixture.mjs"

const decoded = (text) => Buffer.from(text, "base64")
const parsedManifest = async () => JSON.parse(await readVector("build.manifest"))
const checked = async (signed, rules = undefined, frames = [frame]) => verifySigned(signed, rules ?? await policy(), frames)

test("the shared vector preserves whitespace and trailing newlines through WebCrypto", async () => {
  const signed = await envelope()
  const statement = decoded(signed.statement)
  const manifest = decoded(signed.manifest)
  assert.equal(statement.at(-1), 0x0a)
  assert.equal(manifest.at(-1), 0x0a)
  assert.match(statement.toString(), /\n  "version"/)
  assert.match(manifest.toString(), /\n  "files"/)
  const expected = JSON.parse(await readVector("expected.json"))
  const result = await checked(signed)
  assert.equal(result.id, expected.id)
  assert.equal(result.id, hash(statement))
  assert.equal(result.signed, true)
  assert.equal(hash(manifest), expected.manifest)
  assert.deepEqual(result.manifest.files.map(({ path, file }) => ({ path, file })), [
    { path: "assets/app.js", file: "assets/app.js" },
    { path: "assets/worker.js", file: "assets/worker.js" },
    { path: "index.html", file: "index.tunnel.html" },
  ])
  const { jwk } = JSON.parse(await readVector("public-key.json"))
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decoded(signed.signature), statement), true)
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decoded(signed.signature), statement.subarray(0, -1)), false)
  assert.equal(await checkFiles(result.manifest, async (path) => {
    const file = result.manifest.files.find((entry) => entry.path === path)
    return file && readVector(`web/${file.file}`)
  }), undefined)
})

for (const field of ["path", "size", "file"]) {
  test(`changing signed manifest ${field} is refused`, async () => {
    const signed = await envelope()
    const manifest = JSON.parse(decoded(signed.manifest))
    manifest.files[0][field] = field === "size" ? manifest.files[0].size + 1 : "assets/changed.js"
    signed.manifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`).toString("base64")
    await assert.rejects(() => checked(signed))
  })
}

test("a missing or altered file is refused during activation checks", async () => {
  const { manifest } = await checked(await envelope())
  const body = async (path) => readVector(`web/${manifest.files.find((file) => file.path === path).file}`)
  assert.match(await checkFiles(manifest, async (path) => path === "assets/worker.js" ? undefined : body(path)), /missing/)
  assert.match(await checkFiles(manifest, async (path) => path === "assets/app.js" ? Buffer.alloc((await body(path)).length, 0x20) : body(path)), /wrong hash/)
  assert.match(await checkFiles(manifest, async (path) => path === "assets/app.js" ? Buffer.alloc(1) : body(path)), /wrong size/)
})

test("an obsolete viewer frame is refused even with a valid signature", async () => {
  const manifest = await parsedManifest()
  manifest.viewerFrame = "0".repeat(64)
  await assert.rejects(() => signedManifest(manifest).then((signed) => checked(signed)))
  await assert.rejects(async () => checked(await envelope(), undefined, []))
})

test("a changed signature is refused", async () => {
  const signed = await envelope()
  const signature = decoded(signed.signature)
  signature[0] ^= 1
  signed.signature = signature.toString("base64")
  await assert.rejects(() => checked(signed))
})

test("the statement's manifest digest is checked after a valid signature", async () => {
  const signed = await signedManifest(await parsedManifest(), { manifest: "0".repeat(64) })
  await assert.rejects(() => checked(signed))
})

test("unsigned source builds work under any and are refused under release and key lists", async () => {
  const { signature: _signature, ...unsigned } = await envelope()
  assert.equal((await checked(unsigned, await policy("any"))).signed, false)
  await assert.rejects(() => checked(unsigned))
  await assert.rejects(async () => checked(unsigned, await policy(["probe-s-test-only"])))
})

test("the envelope bound counts decoded raw bytes", async () => {
  const under = await boundaryEnvelope(maxEnvelopeBytes - 1)
  const over = await boundaryEnvelope(maxEnvelopeBytes + 1)
  assert.equal(decoded(under.statement).length + decoded(under.manifest).length, maxEnvelopeBytes - 1)
  assert.ok(under.statement.length + under.manifest.length > maxEnvelopeBytes)
  assert.equal((await checked(under, await policy("any"))).signed, false)
  await assert.rejects(async () => checked(over, await policy("any")))
})

test("a revoked build, version below the floor, or excluded signer is refused", async () => {
  const signed = await envelope()
  const rules = await policy()
  await assert.rejects(() => checked(signed, { ...rules, revoked: [hash(decoded(signed.statement))] }))
  await assert.rejects(() => checked(signed, { ...rules, floor: "1.2.4" }))
  await assert.rejects(() => checked(signed, { ...rules, mode: ["another-key"] }))
  assert.equal((await checked(signed, { ...rules, mode: ["probe-s-test-only"] })).signed, true)
})

test("signed unsafe logical and disk paths are refused", async () => {
  for (const field of ["path", "file"]) {
    for (const path of ["../escape.js", "/absolute.js", "assets/.hidden", "assets//empty.js", "assets/back\\slash.js", "assets/query?x", "build.sig"]) {
      const manifest = await parsedManifest()
      manifest.files[0][field] = path
      await assert.rejects(() => signedManifest(manifest).then((signed) => checked(signed)), `${field} ${path}`)
    }
  }
})
