// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createPrivateKey, sign } from "node:crypto"
import { readFile } from "node:fs/promises"

export const vector = new URL("./vector/", import.meta.url)
export const readVector = (name) => readFile(new URL(name, vector))
export const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
export const frame = "053562282b03e0191ba7b0e43509438f99cbed20a002971e824b88859825b598"
export const maxEnvelopeBytes = 4 * 1024 * 1024

export const envelope = async () => ({
  statement: (await readVector("build.statement")).toString("base64"),
  manifest: (await readVector("build.manifest")).toString("base64"),
  signature: (await readVector("build.sig")).toString("base64"),
})

export const policy = async (mode = "release") => ({
  format: 1,
  revision: 1,
  mode,
  keys: [JSON.parse(await readVector("public-key.json"))],
  floor: "1.0.0",
  revoked: [],
})

/** Signed variants isolate structure and policy checks from signature failure. */
export const signedManifest = async (manifest, statementFields = {}) => {
  const rawManifest = Buffer.from(typeof manifest === "string" ? manifest : `${JSON.stringify(manifest, null, 2)}\n`)
  const statement = Buffer.from(`novadeck-web-build/1\n${JSON.stringify({ version: "1.2.3", commit: "0123456789abcdef0123456789abcdef01234567", manifest: hash(rawManifest), ...statementFields })}\n`)
  const key = createPrivateKey(await readVector("test-only-private-key.pem"))
  return {
    statement: statement.toString("base64"),
    manifest: rawManifest.toString("base64"),
    signature: sign("sha256", statement, { key, dsaEncoding: "ieee-p1363" }).toString("base64"),
  }
}

/** Produce valid JSON envelopes immediately either side of the raw-byte bound. */
export const boundaryEnvelope = async (bytes) => {
  const manifest = await readVector("build.manifest")
  let statement = Buffer.from(`novadeck-web-build/1\n${JSON.stringify({ version: "1.2.3", commit: "0123456789abcdef0123456789abcdef01234567", manifest: hash(manifest) })}\n`)
  statement = Buffer.concat([statement, Buffer.alloc(bytes - manifest.length - statement.length, 0x20)])
  return { statement: statement.toString("base64"), manifest: manifest.toString("base64") }
}
