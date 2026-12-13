// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.3 HTTP surface and §1.4 admission.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { computer, get, Guest, Host, hostName, OPEN_WILDCARD, pair, sleep, startRelay, Sock, type Relay } from "../src/harness.ts";
import { admitHeader, b64u, minuteNow } from "../src/v1.ts";

const vectors = JSON.parse(readFileSync(new URL("../vectors/v1.json", import.meta.url), "utf8"));

describe("http surface", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay(OPEN_WILDCARD)));
  after(() => relay.stop());

  it("/version gives the relay's facts, uncached, with the relay's clock", async () => {
    const c = computer();
    const r = await get(relay, hostName(c), "/version");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const time = Number(r.headers.get("novadeck-tunnel-time"));
    assert.ok(Math.abs(time - Date.now()) < 5000);
    assert.ok(r.headers.get("date"));
    const v = JSON.parse(r.text);
    assert.deepEqual(v.protocols, ["v1"]);
    assert.equal(v.maxHosts, 16);
    assert.equal(v.mode, "open");
    assert.equal(v.layout, "wildcard");
    assert.equal(v.configured, true);
    assert.equal(v.drained, false);
    assert.equal(v.slot, null);
    assert.equal(v.rate, 8 * 1024 * 1024);
    assert.equal(v.burst, 4 * 1024 * 1024);
    assert.equal(v.cap, 4 * 1024 * 1024);
    assert.ok(Array.isArray(v.channels));
    assert.equal(typeof v.time, "number");
  });

  it("/v1/state gives commit, drained, configured", async () => {
    const r = await get(relay, hostName(computer()), "/v1/state");
    assert.equal(r.status, 200);
    const s = JSON.parse(r.text);
    assert.equal(s.drained, false);
    assert.equal(s.configured, true);
    assert.equal(typeof s.commit, "string");
  });

  it("answers only on slot-shaped hostnames", async () => {
    for (const host of ["novadeck.link", "abc.novadeck.link", "a.b.novadeck.link", "CC5GQLEK2E2RHFY6RNLIQGVLRP1.novadeck.link", "example.com"]) {
      const r = await get(relay, host, "/version");
      assert.equal(r.status, 404, host);
      assert.equal(r.headers.get("novadeck-tunnel-reason"), "not-a-slot");
    }
  });

  it("refuses a plain GET on an upgrade path with 426", async () => {
    const r = await get(relay, hostName(computer()), "/v1/guest");
    assert.equal(r.status, 426);
    assert.equal(r.text, "upgrade");
  });

  it("serves the loader's / on a slot origin", async () => {
    const r = await get(relay, hostName(computer()), "/");
    assert.equal(r.status, 200);
  });

  it("old protocol paths refuse HTTP requests and WebSocket upgrades", async () => {
    const c = computer();
    for (const prefix of ["r1", "r2"]) {
      for (const role of ["host", "guest", "data", "state"]) {
        const path = `/${prefix}/${role}`;
        const answer = await get(relay, hostName(c), path);
        assert.equal(answer.status, 404, path);
        assert.equal(answer.text, "not-found", path);
        const socket = new Sock(relay, hostName(c), path);
        const refusal = await socket.refused;
        assert.equal(refusal.status, 404, path);
        assert.equal(refusal.reason, "not-found", path);
      }
    }
  });

  it("404s an unknown path", async () => {
    const r = await get(relay, hostName(computer()), "/nope");
    assert.equal(r.status, 404);
    assert.equal(r.text, "not-found");
  });
});

describe("admission", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay(OPEN_WILDCARD)));
  after(() => relay.stop());

  /** The current minute, waiting out its last 3 s first: a test that sends minutes relative to
   *  it then can't straddle a boundary between computing a header and the relay checking it. */
  const steadyMinute = async () => {
    const into = Date.now() % 60_000;
    if (into > 57_000) await sleep(60_000 - into + 50);
    return minuteNow();
  };

  const refusedWith = async (s: Sock) => {
    const r = await s.refused;
    return `${r.status} ${r.reason}`;
  };

  it("admits a valid host", async () => {
    const h = new Host(relay, computer());
    await h.opened;
    h.close();
  });

  it("refuses a missing, oversize or malformed header with 400 malformed", async () => {
    const c = computer();
    const good = admitHeader({ key: c.key, origin: `https://${hostName(c)}`, minute: minuteNow(), knock: c.knock });
    const bytes = good.bytes;
    const cases: Record<string, string> = {
      missing: "",
      oversize: "A".repeat(1025),
      padded: good.header + "=",
      "bad char": good.header.slice(0, -1) + "!",
      "trailing byte": b64u(Buffer.concat([bytes, Buffer.from([0])])),
      "format 2": b64u(Buffer.concat([Buffer.from([2]), bytes.subarray(1)])),
      "flags bit 1": b64u(Buffer.concat([Buffer.from([1, 2]), bytes.subarray(2)])),
      truncated: b64u(bytes.subarray(0, 120)),
    };
    for (const [name, header] of Object.entries(cases)) {
      const s = new Sock(relay, hostName(c), "/v1/host", header ? { "novadeck-tunnel-admit": header } : {});
      assert.equal(await refusedWith(s), "400 malformed", name);
    }
  });

  it("refuses a rebind whose expected slot isn't slot-shaped or the wrong length", async () => {
    const c = computer();
    for (const rebind of ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcde"]) {
      let header: string;
      try {
        header = admitHeader({ key: c.key, origin: `https://${hostName(c)}`, minute: minuteNow(), knock: c.knock, rebind }).header;
      } catch {
        continue;
      }
      const s = new Sock(relay, hostName(c), "/v1/host", { "novadeck-tunnel-admit": header });
      assert.equal(await refusedWith(s), "400 malformed", rebind);
    }
  });

  it("refuses a key that isn't the hostname's slot with 400 slot", async () => {
    const a = computer();
    const b = computer();
    assert.equal(await refusedWith(new Host(relay, a, { host: hostName(b), origin: `https://${hostName(b)}` })), "400 slot");
  });

  it("refuses a minute off by 2 with 401 clock and gives the relay's time", async () => {
    const c = computer();
    const m = await steadyMinute();
    for (const d of [-2, 2]) {
      const s = new Host(relay, c, { minute: m + d });
      const r = await s.refused;
      assert.equal(`${r.status} ${r.reason}`, "401 clock");
      assert.ok(Math.abs(r.time - Date.now()) < 5000);
    }
    const ok = new Host(relay, c, { minute: m - 1 });
    await ok.opened;
    ok.close();
  });

  it("refuses a bad signature, or one over another origin, with 401 signature", async () => {
    const c = computer();
    assert.equal(await refusedWith(new Host(relay, c, { origin: "https://other.example" })), "401 signature");
    const h = admitHeader({ key: c.key, origin: `https://${hostName(c)}`, minute: minuteNow(), knock: c.knock });
    const bad = Buffer.from(h.bytes);
    bad[110] ^= 1; // inside the signature
    assert.equal(await refusedWith(new Sock(relay, hostName(c), "/v1/host", { "novadeck-tunnel-admit": b64u(bad) })), "401 signature");
  });

  it("ignores a secret sent in open mode", async () => {
    const h = new Host(relay, computer(), { secret: "x".repeat(40) });
    await h.opened;
    h.close();
  });

  it("refuses a replayed header with 409 replay", async () => {
    const c = computer();
    const header = admitHeader({ key: c.key, origin: `https://${hostName(c)}`, minute: minuteNow(), knock: c.knock, instance: c.instance }).header;
    const first = new Host(relay, c, { header });
    await first.opened;
    assert.equal(await refusedWith(new Host(relay, c, { header })), "409 replay");
    first.close();
  });

  it("refuses an older admission from the same instance with 409 replay", async () => {
    const c = computer();
    const m = await steadyMinute();
    const first = new Host(relay, c, { minute: m });
    await first.opened;
    assert.equal(await refusedWith(new Host(relay, c, { minute: m - 1 })), "409 replay");
    first.close();
  });

  it("a newer socket from the same instance supersedes the older with 1000", async () => {
    const c = computer();
    const a = new Host(relay, c);
    await a.opened;
    const b = new Host(relay, c);
    await b.opened;
    assert.deepEqual(await a.closedWithin(), { code: 1000, reason: "superseded" });
    b.close();
  });

  it("another instance replaces the host at its knock with 4004, and pairs survive", async () => {
    const c = computer();
    const a = new Host(relay, c);
    await a.opened;
    const { guest, data } = await pair(relay, a, c);
    const b = new Host(relay, { ...c, instance: Buffer.alloc(16, 9) });
    await b.opened;
    assert.deepEqual(await a.closedWithin(), { code: 4004, reason: "replaced" });
    // the pair is independent of the control socket
    guest.send(Buffer.from("still here"));
    assert.equal((await data.next()).toString(), "still here");
    // and the new host serves new guests
    const p2 = await pair(relay, b, c);
    for (const s of [guest, data, p2.guest, p2.data, b]) s.close();
  });

  it("answers each refusal vector as v1.json says", async () => {
    for (const v of vectors.refusals as { name: string; header: string; expect: string }[]) {
      const s = new Sock(relay, `${vectors.slot}.novadeck.link`, "/v1/host", { "novadeck-tunnel-admit": v.header });
      assert.equal(await refusedWith(s), v.expect, v.name);
    }
  });

  it("a max-size owner header fits the limit (602 characters)", () => {
    assert.equal(vectors.admissions[3].headerLength, 602);
  });
});

describe("admission: per-IP rate", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ MODE: "open", DOMAIN: OPEN_WILDCARD.DOMAIN })));
  after(() => relay.stop());

  it("plain GETs and upgrades under /v1/ share the default 50 requests per IP", async (t) => {
    if (process.env.RELAY_TARGET === "cloudflare") return t.skip("a Cloudflare rule, not code");
    const c = computer();
    const statuses: number[] = [];
    for (let i = 0; i < 52; i++) statuses.push((await get(relay, hostName(c), i % 2 ? "/v1/state" : "/v1/guest")).status);
    assert.equal(statuses.filter((s) => s === 429).length, 2);
    const g = new Guest(relay, hostName(c), c.knock);
    assert.equal((await g.refused).status, 429);
    assert.equal((await new Host(relay, c).refused).status, 429);
    assert.equal((await get(relay, hostName(c), "/version")).status, 200);
    for (const prefix of ["r1", "r2"]) {
      assert.equal((await get(relay, hostName(c), "/" + prefix + "/state")).status, 404);
    }
  });
});
