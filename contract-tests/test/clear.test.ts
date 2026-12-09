// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.3 `/loader/clear`: the loader's way to clear its origin, tabs still running an old build
// included (`Clear-Site-Data`). Only a same-origin fetch with its header gets it: a link, a form or
// another site can't make a phone forget its pairings.
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { computer, hostName, OPEN_WILDCARD, SECRET, startRelay, type Relay } from "../src/harness.ts";

const FAST = { TEST_TIMESCALE: "10", IP_RATE: "1000000" };

function ask(relay: Relay, host: string, method: string, headers: Record<string, string> = {}): Promise<{ status: number; clear: string | null; cache: string | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: relay.port, method, path: "/loader/clear", headers: { host, ...headers } }, (res) => {
      res.resume();
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          clear: (res.headers["clear-site-data"] as string | undefined) ?? null,
          cache: (res.headers["cache-control"] as string | undefined) ?? null,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

for (const [layout, env, host] of [
  ["wildcard", OPEN_WILDCARD, hostName(computer())],
  ["single", { ...FAST, MODE: "owner", ADMIT_SECRET: SECRET }, "relay.example"],
  ["unconfigured", { ...OPEN_WILDCARD, MODE: "bogus" }, hostName(computer())],
] as const) {
  describe(`/loader/clear (${layout})`, () => {
    let relay: Relay;
    before(async () => (relay = await startRelay(env)));
    after(() => relay.stop());

    it("a POST with Novadeck-Clear: 1 gets 204 and Clear-Site-Data, never cached", async () => {
      assert.deepEqual(await ask(relay, host, "POST", { "novadeck-clear": "1" }), { status: 204, clear: '"storage", "cache", "executionContexts"', cache: "no-store" });
    });

    it("anything else gets 404 and clears nothing: a link (GET), a form (POST, no header), a preflight", async () => {
      for (const [method, headers] of [
        ["GET", {}],
        ["GET", { "novadeck-clear": "1" }],
        ["POST", {}],
        ["POST", { "novadeck-clear": "yes" }],
        ["OPTIONS", { "access-control-request-method": "POST", "access-control-request-headers": "novadeck-clear", origin: "https://evil.example" }],
      ] as const) {
        const a = await ask(relay, host, method, headers);
        assert.equal(`${a.status} ${a.clear}`, "404 null", `${method} ${JSON.stringify(headers)}`);
      }
    });
  });
}
