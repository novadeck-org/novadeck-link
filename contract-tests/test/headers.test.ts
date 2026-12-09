// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.12 `HSTS`: with it, every answer the relay makes for a slot's name carries
// Strict-Transport-Security, whatever answers it (the loader, /version, /r1/state, a refusal at the
// front or from a slot); the bare domain's answers don't, and without it none does. Node sends it
// only behind a trusted proxy (TRUST_PROXY=1), so both runs set that.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { computer, DOMAIN, get, hostName, OPEN_WILDCARD, startRelay, type Relay } from "../src/harness.ts";

const HSTS = "max-age=31536000; includeSubDomains";

/** A raw upgrade the relay refuses: its status line and its HSTS header, if any. */
function refusedUpgrade(relay: Relay, host: string, path: string): Promise<{ status: string; hsts: string | null }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(relay.port, "127.0.0.1", () =>
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      ),
    );
    let out = "";
    s.on("data", (d: Buffer) => {
      out += d.toString("latin1");
      if (out.includes("\r\n\r\n")) s.destroy();
    });
    s.on("close", () => {
      const head = out.split("\r\n\r\n")[0] ?? "";
      resolve({ status: head.split("\r\n")[0]?.split(" ")[1] ?? "", hsts: /\r\nstrict-transport-security: ([^\r]*)/i.exec(head)?.[1] ?? null });
    });
    s.on("error", reject);
  });
}

/** Any method; the status and the HSTS header. */
function ask(relay: Relay, method: string, host: string, path: string): Promise<{ status: number; hsts: string | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: relay.port, method, path, headers: { host } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, hsts: (res.headers["strict-transport-security"] as string | undefined) ?? null }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function answers(relay: Relay): Promise<Record<string, string | null>> {
  const c = computer();
  const seen: Record<string, string | null> = {};
  for (const [host, path] of [
    [hostName(c), "/"],
    [hostName(c), "/version"],
    [hostName(c), "/r1/state"],
    [hostName(c), "/r1/host"], // 426 upgrade
    [hostName(c), "/nothing"], // 404 not-found
  ] as const) {
    const a = await get(relay, host, path);
    seen[`${a.status} slot ${path}`] = a.headers.get("strict-transport-security");
  }
  for (const [method, path] of [
    ["HEAD", "/"],
    ["GET", "/app/"], // the loader's 302
  ] as const) {
    const a = await ask(relay, method, hostName(c), path);
    seen[`${a.status} slot ${method} ${path}`] = a.hsts;
  }
  // A refusal from the slot itself: a claim with no reservation.
  const r = await refusedUpgrade(relay, hostName(c), "/r1/data");
  seen[`${r.status} slot /r1/data (upgrade)`] = r.hsts;
  return seen;
}

describe("HSTS=1", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...OPEN_WILDCARD, TRUST_PROXY: "1", HSTS: "1" })));
  after(() => relay.stop());

  it("every answer for a slot's name carries Strict-Transport-Security, without preload", async () => {
    const seen = await answers(relay);
    assert.deepEqual(Object.keys(seen), [
      "200 slot /",
      "200 slot /version",
      "200 slot /r1/state",
      "426 slot /r1/host",
      "404 slot /nothing",
      "200 slot HEAD /",
      "302 slot GET /app/",
      "404 slot /r1/data (upgrade)",
    ]);
    for (const [k, v] of Object.entries(seen)) assert.equal(v, HSTS, k);
  });

  it("the bare domain and other names don't: includeSubDomains there would pin every name under it", async () => {
    for (const host of [DOMAIN, `www.${DOMAIN}`, `${computer().slot}.other.example`]) {
      const a = await get(relay, host, "/version");
      assert.equal(`${a.status} ${a.headers.get("strict-transport-security")}`, "404 null", host);
    }
  });
});

describe("HSTS unset", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...OPEN_WILDCARD, TRUST_PROXY: "1" })));
  after(() => relay.stop());

  it("no answer carries it", async () => {
    for (const [k, v] of Object.entries(await answers(relay))) assert.equal(v, null, k);
  });
});
