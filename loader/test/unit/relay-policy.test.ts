// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { readRelayPolicy } from "../../src/serve/relay-policy.ts"

const key = JSON.parse(readFileSync(new URL("../signed/vector/public-key.json", import.meta.url), "utf8"))
const policy = { format: 1, revision: 1, mode: "any", keys: [key], floor: "0.0.0", revoked: [] }

describe("the relay's serve-time policy", () => {
  it("reports the hash of the exact JSON bytes and its public key ids", async () => {
    const raw = JSON.stringify(policy, null, 2) + "\n"
    const result = await readRelayPolicy(raw)
    expect(result?.status).toEqual({ format: 1, revision: 1, digest: createHash("sha256").update(raw).digest("hex"), mode: "any", keys: [key.id] })
    expect(result?.policy).toEqual(policy)
    expect((await readRelayPolicy(raw.trim()))?.status.digest).not.toBe(result?.status.digest)
  })
  it("accepts release and key selection, including a list that serves no keys", async () => {
    for (const mode of ["release", [key.id], []]) expect(await readRelayPolicy(JSON.stringify({ ...policy, mode }))).not.toBeNull()
  })
  it("closes on invalid structure, unsupported formats and private or invalid keys", async () => {
    for (const change of [
      { format: 2 }, { revision: 0 }, { revision: 1.5 }, { floor: "1.0" }, { floor: "1.0.0-beta.1" },
      { mode: "open" }, { mode: ["missing"] }, { mode: [key.id, key.id] },
      { keys: [key, key] }, { keys: [{ ...key, jwk: { ...key.jwk, d: "secret" } }] },
      { keys: [{ ...key, jwk: { ...key.jwk, crv: "P-384" } }] },
      { keys: [{ ...key, jwk: { ...key.jwk, x: "A".repeat(43) } }] },
      { revoked: ["bad"] }, { revoked: ["a".repeat(64), "a".repeat(64)] },
    ]) expect(await readRelayPolicy(JSON.stringify({ ...policy, ...change })), JSON.stringify(change)).toBeNull()
    for (const raw of [undefined, null, "", "{}", "null", "[]", "{"]) expect(await readRelayPolicy(raw)).toBeNull()
  })
})
