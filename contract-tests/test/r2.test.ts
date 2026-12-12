// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-host routing through the public HTTP/WebSocket front, against both builds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  computer, dial, get, Guest, Host, hostName, OPEN_WILDCARD, originOf, SECRET, Sock, startRelay,
  type Computer, type Protocol, type Relay,
} from "../src/harness.ts";
import { admitHeader, b64u, minuteNow } from "../src/r1.ts";

const sibling = (a: Computer): Computer => ({ ...computer(), slot: a.slot, key: a.key });
const r2 = { protocol: "r2" } as const;
const offline = { code: 4000, reason: "offline" };
const any = (...cs: Computer[]) => "open any " + cs.map((c) => b64u(c.knock)).join(" ");
const ready = (c: Computer) => "ready host=" + b64u(c.knock);
async function refusal(s: Sock, expected: string) {
  const { status, reason } = await s.refused;
  assert.equal(status + " " + reason, expected);
}

describe("r2 on a shared slot", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...OPEN_WILDCARD, TEST_TIMESCALE: "1" })));
  after(() => relay.stop());

  async function host(c: Computer, protocol: Protocol = "r2") {
    const h = new Host(relay, c, { protocol });
    await h.opened;
    if (protocol === "r2") assert.equal(await h.text(), "admitted");
    return h;
  }

  async function offer(c: Computer, text: string) {
    const g = new Guest(relay, hostName(c), null, "r2");
    await g.opened;
    g.send(text);
    return g;
  }

  it("adds only the three upgrades and overwrites external object instructions", async () => {
    const c = computer();
    for (const path of ["/r2/host", "/r2/guest", "/r2/data"]) assert.equal((await get(relay, hostName(c), path)).status, 426);
    for (const path of ["/r2/state", "/r2/hosts", "/r2/guest/"]) assert.equal((await get(relay, hostName(c), path)).status, 404);
    const g = new Sock(relay, hostName(c), "/r2/guest", { "x-novadeck-internal": JSON.stringify({ kind: "guest" }) });
    await g.opened;
    g.send("open " + b64u(c.knock));
    assert.equal(await g.text(), "waiting");
    g.close();
  });

  it("checks path, slot, clock and signature before replay, leaving a valid reservation intact", async () => {
    const c = computer();
    const nonce = randomBytes(16);
    const input = { key: c.key, nonce, origin: originOf(c), minute: minuteNow(), knock: c.knock, instance: c.instance };
    const good = admitHeader({ ...input, format: 2 });
    const h = new Host(relay, c, { ...r2, header: good.header });
    assert.equal(await h.text(), "admitted");
    const g = new Guest(relay, hostName(c), c.knock, "r2");
    const token = await h.nextOpen();
    const changed = Buffer.from(good.bytes);
    changed[70] ^= 1;
    const slot = Buffer.from(good.bytes);
    computer().key.publicKey.copy(slot, 2);
    const clock = Buffer.from(good.bytes);
    clock.writeUInt32BE(minuteNow() + 3, 34); // Still outside the window if the minute rolls over.
    await refusal(new Host(relay, c, { header: good.header }), "400 malformed");
    await refusal(new Host(relay, c, { ...r2, header: admitHeader(input).header }), "400 malformed");
    await refusal(new Host(relay, c, { ...r2, header: b64u(slot) }), "400 slot");
    await refusal(new Host(relay, c, { ...r2, header: b64u(clock) }), "401 clock");
    await refusal(new Host(relay, c, { ...r2, header: b64u(changed) }), "401 signature");
    await refusal(new Host(relay, sibling(c), { nonce }), "409 replay");
    const data = dial(relay, hostName(c), token, "r2");
    assert.equal(await g.text(), ready(c));
    assert.match(await data.text(), /^ready rate=/);
    for (const s of [h, g, data]) s.close();
  });

  for (const guestPath of ["r1", "r2"] as const) {
    it(guestPath + " guests reach both control versions with reverse data dials and independent bytes", async () => {
      const a = computer(), b = sibling(a);
      const ha = await host(a, "r1"), hb = await host(b);
      const ga = new Guest(relay, hostName(a), a.knock, guestPath);
      const ta = await ha.nextOpen();
      ha.send("admit?");
      assert.equal(await ha.text(), "admitted");
      const gb = new Guest(relay, hostName(a), b.knock, guestPath);
      const tb = await hb.nextOpen();
      hb.send("busy " + ta);
      ha.send("busy " + tb);
      await refusal(dial(relay, hostName(a), tb), "404 reservation");
      await refusal(dial(relay, hostName(a), ta, "r2"), "404 reservation");
      const db = dial(relay, hostName(a), tb, "r2");
      assert.match(await db.text(), /^ready rate=/);
      const da = dial(relay, hostName(a), ta);
      assert.match(await da.text(), /^ready rate=/);
      assert.equal(await ga.text(), guestPath === "r1" ? "ready" : ready(a));
      assert.equal(await gb.text(), guestPath === "r1" ? "ready" : ready(b));
      ga.send(Buffer.of(1));
      gb.send(Buffer.of(2));
      da.send(Buffer.of(3));
      db.send(Buffer.of(4));
      for (const [i, s] of [da, db, ga, gb].entries()) assert.deepEqual(await s.next(), Buffer.of(i + 1));
      for (const s of [ha, hb, ga, gb, da, db]) s.close();
    });
  }

  it("waits for a named host while another is awake, and never falls back on its own", async () => {
    const a = computer(), b = sibling(a);
    const hb = await host(b);
    const g = new Guest(relay, hostName(a), a.knock, "r2");
    assert.equal(await g.text(), "waiting");
    const old = new Guest(relay, hostName(a), a.knock);
    assert.deepEqual(await old.closedWithin(), { code: 4002, reason: "unknown-phone" });
    assert.deepEqual(await (await offer(a, any(a))).closedWithin(), offline);
    const ha = await host(a);
    const data = dial(relay, hostName(a), await ha.nextOpen(), "r2");
    assert.equal(await g.text(), ready(a));
    assert.ok(!hb.pending().some((m) => String(m).startsWith("open ")));
    for (const s of [ha, hb, g, data]) s.close();
  });

  it("chooses one offered key in order and closes any guests on replacement", async () => {
    const a = computer(), b = sibling(a), missing = sibling(a);
    const ha = await host(a), hb = await host(b);
    const g = await offer(a, any(missing, b, a));
    const token = await hb.nextOpen();
    const replacement = await host(b, "r1");
    assert.deepEqual(await hb.closedWithin(), { code: 1000, reason: "superseded" });
    assert.deepEqual(await g.closedWithin(), offline);
    await refusal(dial(relay, hostName(a), token, "r2"), "404 reservation");
    const single = await offer(a, any(a));
    const ta = await ha.nextOpen();
    const races = [dial(relay, hostName(a), ta, "r2"), dial(relay, hostName(a), ta, "r2")];
    const results = await Promise.allSettled(races.map((s) => s.opened));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.findIndex((r) => r.status === "rejected");
    await refusal(races[loser]!, "404 reservation");
    assert.equal(await single.text(), ready(a));
    const winner = races[1 - loser]!;
    assert.match(await winner.text(), /^ready rate=/);
    await refusal(dial(relay, hostName(a), ta, "r2"), "404 reservation");
    for (const s of [ha, replacement, winner, single]) s.close();
  });

  it("parses the exact 712-byte maximum, enforces canonical keys and the first-message size exception", async () => {
    const c = computer(), h = await host(c);
    const max = any(...Array.from({ length: 15 }, () => sibling(c)), c);
    assert.equal(max.length, 712);
    const g = await offer(c, "ping");
    assert.equal(await g.next(), "pong");
    g.send(max);
    const data = dial(relay, hostName(c), await h.nextOpen(), "r2");
    assert.equal(await g.text(), ready(c));
    const k = b64u(c.knock);
    for (const text of ["open any", "open any ", any(c, c), "open  " + k, "knock " + k, "open " + k.slice(0, -1) + "B"]) {
      assert.deepEqual(await (await offer(c, text)).closedWithin(), { code: 4006, reason: "knock retry=5" });
    }
    for (const text of [max + " ", "open " + "x".repeat(252)]) {
      assert.deepEqual(await (await offer(c, text)).closedWithin(), { code: 4006, reason: "size retry=5" });
    }
    for (const s of [h, g, data]) s.close();
  });

  it("host 17 must wait for room, a replacement can still fit", async () => {
    const a = computer();
    const hosts = await Promise.all([a, ...Array.from({ length: 15 }, () => sibling(a))].map((c) => host(c)));
    const other = sibling(a);
    await refusal(new Host(relay, other, r2), "503 slot-full");
    const replacement = await host({ ...a, instance: randomBytes(16) });
    assert.deepEqual(await hosts[0]!.closedWithin(), { code: 4004, reason: "replaced" });
    for (const s of [...hosts, replacement]) s.close();
  });

  it("a full pending queue on A cannot take a seat or a reservation from B", async () => {
    const a = computer(), b = sibling(a);
    const ha = await host(a), hb = await host(b);
    const guests: Sock[] = [];
    // An echoed ping proves the preceding request has been processed.
    for (let i = 0; i < 24; i++) {
      const g = await offer(a, any(a));
      g.send("ping");
      assert.equal(await g.next(), "pong");
      guests.push(g);
    }
    for (let i = 0; i < 8; i++) await ha.nextOpen();
    const blocked = await offer(a, any(a));
    const g = await offer(a, any(a, b));
    const data = dial(relay, hostName(b), await hb.nextOpen(), "r2");
    assert.equal(await g.text(), ready(b));
    assert.deepEqual(await blocked.closedWithin(), { code: 4001, reason: "full" });
    assert.ok(!ha.pending().some((m) => String(m).startsWith("open ")));
    for (const s of [ha, hb, g, data, ...guests]) s.close();
  });

  it("saturation is per host and any skips a host with no pair capacity", async () => {
    const a = computer(), b = sibling(a);
    const ha = await host(a), hb = await host(b);
    const sockets: Sock[] = [ha, hb];
    for (let i = 0; i < 16; i++) {
      const g = await offer(a, any(a));
      const data = dial(relay, hostName(a), await ha.nextOpen(), "r2");
      assert.equal(await g.text(), ready(a));
      assert.match(await data.text(), /^ready rate=/);
      sockets.push(g, data);
    }
    const blocked = await offer(a, any(a));
    const g = await offer(a, any(a, b));
    const data = dial(relay, hostName(a), await hb.nextOpen(), "r2");
    assert.equal(await g.text(), ready(b));
    assert.deepEqual(await blocked.closedWithin(), { code: 4001, reason: "pairs" });
    for (const s of [...sockets, g, data]) s.close();
  });

  it("replacing A voids its pending tokens while its pair and B's reservation survive", async () => {
    const a = computer(), b = sibling(a);
    const ha = await host(a), hb = await host(b);
    const first = await offer(a, any(a));
    const established = dial(relay, hostName(a), await ha.nextOpen(), "r2");
    assert.equal(await first.text(), ready(a));
    assert.match(await established.text(), /^ready rate=/);
    const pending = new Guest(relay, hostName(a), a.knock, "r2");
    const ta = await ha.nextOpen();
    const other = await offer(b, any(b));
    const tb = await hb.nextOpen();
    const replacement = await host({ ...a, instance: randomBytes(16) });
    assert.equal(await pending.text(), "waiting");
    const fresh = await replacement.nextOpen();
    assert.notEqual(fresh, ta);
    await refusal(dial(relay, hostName(a), ta, "r2"), "404 reservation");
    const da = dial(relay, hostName(a), fresh, "r2");
    const db = dial(relay, hostName(b), tb, "r2");
    assert.equal(await pending.text(), ready(a));
    assert.equal(await other.text(), ready(b));
    first.send(Buffer.of(42));
    assert.deepEqual(await established.next(), Buffer.of(42));
    for (const s of [ha, hb, first, established, pending, other, replacement, da, db]) s.close();
  });
});

it("single origin: a failed move keeps both hosts, a successful one frees the whole binding", async () => {
  const name = "relay.example";
  const opts = { ...r2, host: name, origin: "https://" + name, secret: SECRET };
  const relay = await startRelay({ MODE: "owner", ADMIT_SECRET: SECRET, MAX_HOSTS: "2" });
  try {
    const a = computer(), b = sibling(a), target = computer();
    const ha = new Host(relay, a, opts), hb = new Host(relay, b, opts);
    assert.equal(await ha.text(), "admitted");
    assert.equal(await hb.text(), "admitted");
    assert.equal(JSON.parse((await get(relay, name, "/version")).text).maxHosts, 2);
    await refusal(new Host(relay, sibling(a), opts), "503 slot-full");
    await refusal(new Host(relay, target, { ...opts, rebind: a.slot, secret: "wrong" }), "401 secret");
    await refusal(new Host(relay, target, { ...opts, rebind: "" }), "409 conflict");
    const sockets: Sock[] = [ha, hb];
    for (const [c, h] of [[a, ha], [b, hb]] as const) {
      const g = new Guest(relay, name, c.knock, "r2");
      const d = dial(relay, name, await h.nextOpen(), "r2");
      assert.equal(await g.text(), ready(c));
      assert.match(await d.text(), /^ready rate=/);
      sockets.push(g, d);
    }
    const next = new Host(relay, target, { ...opts, rebind: a.slot });
    assert.equal(await next.text(), "admitted");
    assert.equal(JSON.parse((await get(relay, name, "/version")).text).slot, target.slot);
    await Promise.all(sockets.map(async (s) => assert.deepEqual(await s.closedWithin(), { code: 4003, reason: "rebound" })));
    next.close();
  } finally {
    await relay.stop();
  }
});

it("invalid MAX_HOSTS leaves discovery available but disables upgrades", async () => {
  const relay = await startRelay({ ...OPEN_WILDCARD, MAX_HOSTS: "66" });
  try {
    const c = computer();
    const v = JSON.parse((await get(relay, hostName(c), "/version")).text);
    assert.equal(v.configured, false);
    assert.equal(v.maxHosts, 16);
    await refusal(new Host(relay, c, r2), "503 unconfigured");
    assert.deepEqual(await new Guest(relay, hostName(c), null, "r2").closedWithin(), { code: 4003, reason: "unconfigured" });
  } finally {
    await relay.stop();
  }
});
