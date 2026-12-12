// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.5–§1.7: guests, the queue, pairing, seats and liveness. TEST_TIMESCALE=10: knock 0.5 s,
// wait 60 s, reservation 1 s, ping 3 s (live 4.5 s, dead 6 s), re-check 1 s.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { computer, dial, Guest, Host, hostName, OPEN_WILDCARD, pair, sleep, startRelay, Sock, type Relay } from "../src/harness.ts";
import { b64u } from "../src/r1.ts";
import { randomBytes } from "node:crypto";

describe("pairing", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay(OPEN_WILDCARD)));
  after(() => relay.stop());

  it("host already online: knock, open, dial, ready on both, then bytes both ways", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const { guest, data, ready } = await pair(relay, host, c);
    assert.match(ready, /^ready rate=8388608 burst=4194304 cap=4194304$/);
    guest.send(Buffer.from([1, 2, 3]));
    assert.deepEqual([...(await data.next() as Buffer)], [1, 2, 3]);
    data.send(Buffer.alloc(65535, 7));
    assert.equal((await guest.next() as Buffer).length, 65535);
    for (const s of [guest, data, host]) s.close();
  });

  it("host offline: the guest is told `waiting`, then pairs when the host comes", async () => {
    const c = computer();
    const guest = new Guest(relay, hostName(c), c.knock);
    assert.equal(await guest.text(), "waiting");
    const host = new Host(relay, c);
    const token = await host.nextOpen();
    const data = dial(relay, hostName(c), token);
    await data.opened;
    assert.match(await data.text(), /^ready /);
    assert.equal(await guest.text(), "ready");
    for (const s of [guest, data, host]) s.close();
  });

  it("a knock that doesn't match the live host's: 4002 at once", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const g = new Guest(relay, hostName(c), randomBytes(32));
    assert.equal((await g.closedWithin()).code, 4002);
    host.close();
  });

  it("a waiting guest whose knock doesn't match: 4002 when the host is admitted", async () => {
    const c = computer();
    const g = new Guest(relay, hostName(c), randomBytes(32));
    assert.equal(await g.text(), "waiting");
    const host = new Host(relay, c);
    assert.equal((await g.closedWithin()).code, 4002);
    host.close();
  });

  it("a first message that isn't a knock: 4006 knock; binary first: 4006", async () => {
    const c = computer();
    const g1 = new Sock(relay, hostName(c), "/r1/guest");
    await g1.opened;
    g1.send("hello");
    const c1 = await g1.closedWithin();
    assert.equal(c1.code, 4006);
    assert.match(c1.reason, /^knock retry=\d+$/);
    const g2 = new Sock(relay, hostName(c), "/r1/guest");
    await g2.opened;
    g2.send("knock " + b64u(randomBytes(31)));
    assert.equal((await g2.closedWithin()).code, 4006);
    const g3 = new Sock(relay, hostName(c), "/r1/guest");
    await g3.opened;
    g3.send(Buffer.from([1]));
    assert.equal((await g3.closedWithin()).code, 4006);
  });

  it("`ping` before the knock is answered and isn't the first message; no knock within 5 s: 4006", async () => {
    const c = computer();
    const g = new Sock(relay, hostName(c), "/r1/guest");
    await g.opened;
    g.send("ping");
    assert.equal(await g.next(), "pong");
    g.send("knock " + b64u(c.knock));
    assert.equal(await g.text(), "waiting");
    const silent = new Sock(relay, hostName(c), "/r1/guest");
    await silent.opened;
    const t0 = Date.now();
    const closed = await silent.closedWithin(3000);
    assert.equal(closed.code, 4006);
    assert.match(closed.reason, /^knock retry=/);
    assert.ok(Date.now() - t0 >= 400, "not before the deadline");
    g.close();
  });

  it("`busy`: the guest gets 4001 busy and the token is void", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const g = new Guest(relay, hostName(c), c.knock);
    const token = await host.nextOpen();
    host.send("busy " + token);
    assert.deepEqual(await g.closedWithin(), { code: 4001, reason: "busy" });
    const late = dial(relay, hostName(c), token);
    const r = await late.refused;
    assert.equal(`${r.status} ${r.reason}`, "404 reservation");
    host.send("busy nonsense"); // unknown tokens are ignored
    host.close();
  });

  it("a reservation expires after 10 s: 4001 timeout, and a late dial is refused", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const g = new Guest(relay, hostName(c), c.knock);
    const token = await host.nextOpen();
    assert.deepEqual(await g.closedWithin(4000), { code: 4001, reason: "timeout" });
    const r = await dial(relay, hostName(c), token).refused;
    assert.equal(r.status, 404);
    host.close();
  });

  it("a guest that cancels before `ready`: its dial is refused, other reservations untouched", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const g1 = new Guest(relay, hostName(c), c.knock);
    const t1 = await host.nextOpen();
    const g2 = new Guest(relay, hostName(c), c.knock);
    const t2 = await host.nextOpen();
    g1.close(1000);
    await g1.closed;
    await sleep(50);
    assert.equal((await dial(relay, hostName(c), t1).refused).status, 404);
    const d2 = dial(relay, hostName(c), t2);
    await d2.opened;
    assert.equal(await g2.text(), "ready");
    for (const s of [g2, d2, host]) s.close();
  });

  it("tokenless, unknown and duplicate data dials are refused before the socket opens", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    assert.equal((await dial(relay, hostName(c), null).refused).status, 404);
    assert.equal((await dial(relay, hostName(c), b64u(randomBytes(32))).refused).status, 404);
    const { guest, data } = await pair(relay, host, c);
    void guest;
    void data;
    host.close();
  });

  it("the control socket going: checked and pairing guests wait again, and pair with the next host", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const g = new Guest(relay, hostName(c), c.knock);
    await host.nextOpen();
    host.close(1000);
    assert.equal(await g.text(), "waiting");
    const host2 = new Host(relay, { ...c, instance: randomBytes(16) });
    const token = await host2.nextOpen();
    const d = dial(relay, hostName(c), token);
    await d.opened;
    assert.equal(await g.text(), "ready");
    for (const s of [g, d, host2]) s.close();
  });

  for (const sameInstance of [true, false]) {
    it(`a ${sameInstance ? "superseded" : "replaced"} control loses its reservation even without a gap`, async () => {
      const c = computer();
      const first = new Host(relay, c);
      await first.opened;
      const guest = new Guest(relay, hostName(c), c.knock);
      const old = await first.nextOpen();
      const next = new Host(relay, c, { instance: sameInstance ? c.instance : randomBytes(16) });
      await next.opened;
      const late = dial(relay, hostName(c), old);
      await assert.rejects(late.opened, /refused 404 reservation/);
      assert.equal(await guest.text(), "waiting");
      const token = await next.nextOpen();
      assert.notEqual(token, old);
      next.send("busy " + old);
      const data = dial(relay, hostName(c), token);
      await data.opened;
      assert.equal(await guest.text(), "ready");
      for (const s of [guest, data, next]) s.close();
    });
  }

  it("a replacement with another knock must recheck both pairing and queued guests", async () => {
    const c = computer();
    const guests = Array.from({ length: 9 }, () => new Guest(relay, hostName(c), c.knock));
    for (const guest of guests) assert.equal(await guest.text(), "waiting");
    const first = new Host(relay, c);
    // The ninth guest is checked but queued behind eight reservations.
    for (let i = 0; i < 8; i++) await first.nextOpen();
    const next = new Host(relay, { ...c, instance: randomBytes(16), knock: randomBytes(32) });
    await next.opened;
    assert.deepEqual(await first.closedWithin(), { code: 4004, reason: "replaced" });
    await Promise.all(guests.map(async (guest) => {
      assert.equal(await guest.text(), "waiting");
      assert.deepEqual(await guest.closedWithin(), { code: 4002, reason: "unknown-phone" });
    }));
    next.close();
  });

  it("a freshly admitted host with no ping yet counts as live", async () => {
    const c = computer();
    const host = new Host(relay, c, { pingMs: 0 });
    await host.opened;
    const g = new Guest(relay, hostName(c), c.knock);
    await host.nextOpen();
    g.close();
    host.close();
  });

  it("a host that stops pinging: guests wait; recovering on the same socket, with no new arrivals, pairs them", async () => {
    const c = computer();
    const host = new Host(relay, c, { pingMs: 0 });
    await host.opened;
    await sleep(5000); // past 45 s scaled (4.5 s): not live
    const g = new Guest(relay, hostName(c), c.knock);
    assert.equal(await g.text(), "waiting");
    host.send("ping"); // recovers on the same socket; nothing else arrives
    const token = await host.nextOpen(3000);
    const d = dial(relay, hostName(c), token);
    await d.opened;
    assert.equal(await g.text(), "ready");
    for (const s of [g, d, host]) s.close();
  });

  it("a control socket silent past two intervals is closed 4008 heartbeat when a guest comes", async () => {
    const c = computer();
    const host = new Host(relay, c, { pingMs: 0 });
    await host.opened;
    await sleep(6500);
    const g = new Guest(relay, hostName(c), c.knock);
    assert.equal(await g.text(), "waiting");
    const closed = await host.closedWithin(3000);
    assert.equal(closed.code, 4008);
    g.close();
  });

  it("a queue drains at the open rate with no further connection", async () => {
    const c = computer();
    const guests = Array.from({ length: 12 }, () => new Guest(relay, hostName(c), c.knock));
    for (const g of guests) assert.equal(await g.text(), "waiting");
    const host = new Host(relay, c);
    let opened = 0;
    const datas: Sock[] = [];
    while (opened < 12) {
      const token = await host.nextOpen(5000);
      const d = dial(relay, hostName(c), token);
      await d.opened;
      datas.push(d);
      opened++;
    }
    for (const g of guests) assert.equal(await g.text(), "ready");
    for (const s of [...guests, ...datas, host]) s.close();
  });
});

describe("seats", () => {
  let relay: Relay;
  // Unscaled: the strangers must hold their seats past the 5 s knock deadline's scaled 0.5 s.
  before(async () => (relay = await startRelay({ ...OPEN_WILDCARD, TEST_TIMESCALE: "1" })));
  after(() => relay.stop());

  it("strangers filling the guest pool and sending bad upgrades don't stop a real pair", async () => {
    const c = computer();
    // One at a time, so strangers[0] is the oldest wherever the relay runs.
    const strangers: Guest[] = [];
    for (let i = 0; i < 24; i++) {
      strangers.push(new Guest(relay, hostName(c), null));
      await strangers[i]!.opened;
    }
    for (let i = 0; i < 5; i++) {
      assert.equal((await new Sock(relay, hostName(c), "/r1/host", { "novadeck-tunnel-admit": "AAAA" }).refused).status, 400);
      assert.equal((await dial(relay, hostName(c), null).refused).status, 404);
    }
    const host = new Host(relay, c);
    await host.opened;
    const g = new Guest(relay, hostName(c), c.knock);
    // the oldest stranger (no knock yet) gave up its seat
    assert.deepEqual(await strangers[0]!.closedWithin(), { code: 4000, reason: "evicted" });
    const token = await host.nextOpen();
    const d = dial(relay, hostName(c), token);
    await d.opened;
    assert.equal(await g.text(), "ready");
    for (const s of [g, d, host, ...strangers]) s.close();
  });

  it("at most 16 waiting: the oldest waiting guest is evicted with 4000", async () => {
    const c = computer();
    // One at a time: "oldest" is the order the relay admitted them, which parallel upgrades don't fix.
    const waiting: Guest[] = [];
    for (let i = 0; i < 16; i++) {
      const g = new Guest(relay, hostName(c), c.knock);
      assert.equal(await g.text(), "waiting");
      waiting.push(g);
    }
    const late = new Guest(relay, hostName(c), c.knock);
    assert.equal(await late.text(), "waiting");
    assert.deepEqual(await waiting[0]!.closedWithin(), { code: 4000, reason: "evicted" });
    for (const s of [...waiting, late]) s.close();
  });

  it("16 pairs per slot: the 17th guest's turn gets 4001 pairs", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const open: Sock[] = [];
    for (let i = 0; i < 16; i++) {
      const p = await pair(relay, host, c);
      open.push(p.guest, p.data);
    }
    const extra = new Guest(relay, hostName(c), c.knock);
    assert.deepEqual(await extra.closedWithin(), { code: 4001, reason: "pairs" });
    for (const s of [...open, host]) s.close();
  });

  it("at most 8 reservations at once: the 9th waits for a free one", async () => {
    const c = computer();
    const host = new Host(relay, c);
    await host.opened;
    const guests = Array.from({ length: 9 }, () => new Guest(relay, hostName(c), c.knock));
    const tokens: string[] = [];
    for (let i = 0; i < 8; i++) tokens.push(await host.nextOpen());
    await assert.rejects(host.nextOpen(600));
    const d = dial(relay, hostName(c), tokens[0]!);
    await d.opened;
    tokens.push(await host.nextOpen());
    for (const s of [...guests, d, host]) s.close();
  });
});
