// SPDX-License-Identifier: AGPL-3.0-or-later
// A configured contract fixture must never mask fail-closed behavior on a bare relay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { computer, DOMAIN, get, hostName, startRelay, TEST_POLICY } from "../src/harness.ts";

const env = { MODE: "open", DOMAIN, IP_RATE: "1000000" };

describe("the contract fixture's build policy", () => {
  it("sets its explicit policy on start and restart", async () => {
    const relay = await startRelay(env);
    const host = hostName(computer());
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await relay.restart(env);
        const version = JSON.parse((await get(relay, host, "/version")).text);
        assert.equal(version.policy.mode, "any");
        assert.equal(version.policy.digest, createHash("sha256").update(TEST_POLICY).digest("hex"));
        assert.equal((await get(relay, host, "/")).status, 200);
      }
    } finally { await relay.stop(); }
  });

  it("omits policy configuration when explicitly requested and serves no loader or worker", async () => {
    const relay = await startRelay(env, undefined, { policy: null });
    const host = hostName(computer());
    try {
      assert.equal(JSON.parse((await get(relay, host, "/version")).text).policy, null);
      for (const path of ["/", "/index.html", "/client.js", "/sw.js", "/loader/loader.js", "/app/"]) {
        assert.equal((await get(relay, host, path)).status, 503, path);
      }
    } finally { await relay.stop(); }
  });
});
