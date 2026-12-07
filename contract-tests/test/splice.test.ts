// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.7: after `ready`: forwarding, text, receipts, the cap, the pair rate, closes crossing.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { computer, Host, OPEN_WILDCARD, pair, sleep, startRelay, type Relay, type Sock } from "../src/harness.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

/** The bytes of credit a socket has been granted by its peer's `honest` receiver, through the relay. */
const credit = new WeakMap<Sock, number>();

/**
 * Send `total` bytes in maximum-size messages. `windowed`: keep at most the channel's 1 MiB in flight
 * against credit that comes back through the relay (as an honest sender does, contract 2). Else as
 * fast as the socket takes them.
 */
async function flood(from: Sock, total: number, windowed = false): Promise<void> {
  const chunk = 65535;
  const buf = Buffer.alloc(chunk, 1);
  if (windowed) {
    credit.set(from, 0);
    from.ws.on("message", (d: Buffer, isBinary: boolean) => {
      if (isBinary && d.length === 9 && d[0] === 0xcc) credit.set(from, Number(d.readBigUInt64BE(1)));
    });
  }
  for (let sent = 0; sent < total; sent += chunk) {
    if (from.ws.readyState !== 1) return;
    from.send(buf);
    while (from.ws.bufferedAmount > 1 * MiB) await sleep(1);
    while (windowed && sent + chunk - (credit.get(from) ?? 0) > 1 * MiB && from.ws.readyState === 1) await sleep(1);
  }
}

/**
 * Act as an honest receiver: at every 256 KiB boundary crossed, the receipt first, then credit for
 * the same bytes (a 9-byte binary message the far end's `flood` reads), as contract 2 orders them.
 */
function honest(s: Sock): void {
  let step = 0;
  s.ws.on("message", (_d: Buffer, isBinary: boolean) => {
    if (!isBinary) return;
    const k = Math.floor(s.received / (256 * KiB));
    if (k > step) {
      step = k;
      s.send("ack " + s.received);
      const c = Buffer.alloc(9);
      c[0] = 0xcc;
      c.writeBigUInt64BE(BigInt(s.received), 1);
      s.send(c);
    }
  });
}

describe("splice", () => {
  let relay: Relay;
  let host: Host;
  const c = computer();
  before(async () => {
    relay = await startRelay(OPEN_WILDCARD);
    host = new Host(relay, c);
    await host.opened;
  });
  after(async () => {
    host.close();
    await relay.stop();
  });

  it("forwards binary as is, in order, one message for one", async () => {
    const { guest, data } = await pair(relay, host, c);
    for (let i = 0; i < 50; i++) guest.send(Buffer.from([i, i + 1]));
    for (let i = 0; i < 50; i++) assert.deepEqual([...((await data.next()) as Buffer)], [i, i + 1]);
    guest.send(Buffer.alloc(0));
    assert.equal(((await data.next()) as Buffer).length, 0);
    guest.close();
  });

  it("`ping` after the splice gets `pong` and isn't forwarded", async () => {
    const { guest, data } = await pair(relay, host, c);
    guest.send("ping");
    assert.equal(await guest.next(), "pong");
    data.send("ping");
    assert.equal(await data.next(), "pong");
    guest.send(Buffer.from([9]));
    assert.deepEqual([...((await data.next()) as Buffer)], [9]);
    guest.close();
  });

  it("other text after the splice closes the pair 4006 text", async () => {
    const { guest, data } = await pair(relay, host, c);
    guest.send("hello");
    const a = await guest.closedWithin();
    const b = await data.closedWithin();
    assert.equal(a.code, 4006);
    assert.equal(b.code, 4006);
    assert.match(a.reason, /^text retry=\d+$/);
  });

  it("a binary message over 65,535 bytes closes the pair 4006 size", async () => {
    const { guest, data } = await pair(relay, host, c);
    guest.send(Buffer.alloc(65536));
    assert.equal((await data.closedWithin()).code, 4006);
  });

  for (const [code, reason] of [
    [1000, "bye"],
    [1001, "going away"],
    [4321, "app reason ".repeat(10).slice(0, 100)],
    [4005, "update guest"],
  ] as const) {
    it(`a close with ${code} crosses with its reason`, async () => {
      const { guest, data } = await pair(relay, host, c);
      guest.close(code, reason);
      assert.deepEqual(await data.closedWithin(), { code, reason });
    });
  }

  it("other codes cross as 4008 lost", async () => {
    const { guest, data } = await pair(relay, host, c);
    data.close(3001, "x");
    assert.deepEqual(await guest.closedWithin(), { code: 4008, reason: "lost" });
  });

  it("a peer lost without a close reaches the other side as 4008", async () => {
    const { guest, data } = await pair(relay, host, c);
    guest.terminate();
    assert.equal((await data.closedWithin()).code, 4008);
  });

  it("an honest receiver moves 20 MiB with receipts; one that stops acking is closed at the cap; an unrelated pair is untouched", async () => {
    const a = await pair(relay, host, c);
    const b = await pair(relay, host, c);
    const other = await pair(relay, host, c);
    honest(a.guest);
    // b's guest never acks: as a receiver that stopped reading looks to the relay.
    await flood(a.data, 20 * MiB, true);
    await flood(b.data, 6 * MiB);
    const closed = await b.guest.closedWithin();
    assert.equal(closed.code, 4006);
    assert.match(closed.reason, /^backlog retry=\d+$/);
    assert.equal((await b.data.closedWithin()).code, 4006);
    assert.ok(b.guest.received <= 4 * MiB, `forwarded ${b.guest.received} past the cap`);
    assert.ok(b.guest.received > 4 * MiB - 64 * KiB);
    for (let i = 0; i < 100 && a.guest.received < 20 * MiB - 64 * KiB; i++) await sleep(100);
    assert.ok(a.guest.received >= 20 * MiB - 64 * KiB, `honest pair got ${a.guest.received}`);
    assert.equal(a.guest.ws.readyState, 1, "honest pair still open");
    other.guest.send(Buffer.from([1]));
    assert.deepEqual([...((await other.data.next()) as Buffer)], [1]);
    for (const s of [a.guest, other.guest]) s.close();
  });

  it("the cap holds in both directions", async () => {
    const p = await pair(relay, host, c);
    await flood(p.guest, 5 * MiB);
    assert.equal((await p.data.closedWithin()).code, 4006);
  });

  const badAcks: [string, (received: number) => string][] = [
    ["malformed", () => "ack 01"],
    ["signed", () => "ack +300000"],
    ["16 digits", () => "ack 1000000000000000"],
    ["above forwarded", (n) => "ack " + (n + 1)],
  ];
  for (const [name, ack] of badAcks) {
    it(`a bad receipt (${name}) closes the pair 4006 ack`, async () => {
      const { guest, data } = await pair(relay, host, c);
      data.send(Buffer.alloc(65535));
      data.send(Buffer.alloc(65535));
      await guest.next();
      await guest.next();
      guest.send(ack(guest.received));
      const closed = await data.closedWithin();
      assert.equal(closed.code, 4006);
      assert.match(closed.reason, /^ack retry=\d+$/);
    });
  }

  it("receipts must advance by at least 64 KiB: equal, decreasing and too-close ones close", async () => {
    for (const second of [(n: number) => n, (n: number) => n - 1, (n: number) => n + 1000]) {
      const { guest, data } = await pair(relay, host, c);
      for (let i = 0; i < 6; i++) data.send(Buffer.alloc(65535));
      for (let i = 0; i < 6; i++) await guest.next();
      const first = 2 * 65535;
      guest.send("ack " + first);
      guest.send("ack " + second(first));
      assert.equal((await data.closedWithin()).code, 4006);
    }
  });

  it("a receipt below 64 KiB is too close to zero", async () => {
    const { guest, data } = await pair(relay, host, c);
    data.send(Buffer.alloc(1000));
    await guest.next();
    guest.send("ack 1000");
    assert.equal((await data.closedWithin()).code, 4006);
  });
});

describe("splice: pair rate", () => {
  let relay: Relay;
  let host: Host;
  const c = computer();
  before(async () => {
    relay = await startRelay({ ...OPEN_WILDCARD, RATE: String(64 * KiB), BURST: String(128 * KiB) });
    host = new Host(relay, c);
    await host.opened;
  });
  after(async () => {
    host.close();
    await relay.stop();
  });

  it("a direction carrying more than rate × 10 s + burst within 10 s closes the pair 4006 rate", async () => {
    const { guest, data, ready } = await pair(relay, host, c);
    assert.match(ready, /rate=65536 burst=131072/);
    honest(guest);
    // 10 × 64 KiB + 128 KiB = 786,432 bytes: 12 maximum messages (786,420) pass, the 13th doesn't.
    for (let i = 0; i < 12; i++) data.send(Buffer.alloc(65535));
    await sleep(100);
    assert.equal(guest.ws.readyState, 1);
    data.send(Buffer.alloc(65535));
    const closed = await data.closedWithin();
    assert.equal(closed.code, 4006);
    assert.match(closed.reason, /^rate retry=\d+$/);
  });

  it("the other direction has its own window", async () => {
    const { guest, data } = await pair(relay, host, c);
    honest(guest);
    honest(data);
    for (let i = 0; i < 11; i++) data.send(Buffer.alloc(65535));
    for (let i = 0; i < 11; i++) guest.send(Buffer.alloc(65535));
    await sleep(200);
    assert.equal(guest.ws.readyState, 1);
    assert.equal(data.ws.readyState, 1);
    guest.close();
  });
});
