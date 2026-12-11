// SPDX-License-Identifier: AGPL-3.0-or-later
// Exercise the real relay routes with the bundled loader rather than the contract stub.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { get, startRelay } from "../../contract-tests/src/harness.ts";

const raw = JSON.stringify({ format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] }) + "\n";
const env = { MODE: "open", DOMAIN: "novadeck.link", IP_RATE: "1000000" };
const host = `${"a".repeat(26)}.novadeck.link`;

describe("the relay's serve-time build policy", () => {
  it("serves no loader or worker without a policy", async () => {
    const relay = await startRelay(env, undefined, { policy: null });
    try {
      assert.equal(JSON.parse((await get(relay, host, "/version")).text).policy, null);
      for (const path of ["/", "/client.js", "/sw.js", "/app/"]) assert.equal((await get(relay, host, path)).status, 503, path);
    } finally { await relay.stop(); }
  });
  it("reports the exact policy digest and serves a complete configured worker", async () => {
    const relay = await startRelay({ ...env, RELAY_POLICY: raw });
    try {
      const metadata = JSON.parse((await get(relay, host, "/version")).text).policy;
      assert.deepEqual(metadata, { format: 1, revision: 1, digest: createHash("sha256").update(raw).digest("hex"), mode: "any", keys: [] });
      assert.equal((await get(relay, host, "/")).status, 200);
      const worker = await get(relay, host, "/sw.js");
      assert.equal(worker.status, 200);
      assert.match(worker.text, /"revision":1/);
      assert.doesNotMatch(worker.text, /__ND_RELAY_POLICY_TEMPLATE__/);
    } finally { await relay.stop(); }
  });
});
