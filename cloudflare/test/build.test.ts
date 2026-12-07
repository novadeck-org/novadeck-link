// SPDX-License-Identifier: AGPL-3.0-or-later
// The Cloudflare build's own checks (design §8), run locally under `wrangler dev`: a slot object
// that hibernates keeps its pairs' counters in their attachments, a receipt can come after the
// sleep, and settings and the binding behave across restarts. The contract suite covers the rest
// (RELAY_TARGET=cloudflare).
//
// Not covered locally: settings changed under live sockets. Every restart of `wrangler dev` drops
// its sockets, as a deploy does on Cloudflare (a new version restarts the objects), so the core's
// wake-time checks (a changed secret, a drain) can only be reached by sockets that outlive a
// settings change, which neither runtime keeps. They stay as a guard, and the Node build tests them.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

process.env.RELAY_TARGET = "cloudflare";
const { computer, DOMAIN, get, Host, hostName, pair, SECRET, sleep, startRelay } = await import("../../contract-tests/src/harness.ts");
const { admitHeader, minuteNow } = await import("../../contract-tests/src/r1.ts");
type Relay = Awaited<ReturnType<typeof startRelay>>;

const KiB = 1024;
const MiB = 1024 * KiB;
const CAP = 4 * MiB;
/** workerd evicts an idle object with only hibernatable sockets after about 10 s. */
const SLEEP_MS = 15_000;

describe("cloudflare build: hibernation", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ MODE: "open", DOMAIN, IP_RATE: "1000000" })));
  after(() => relay.stop());

  it("a pair keeps its counters across a sleep: a receipt after it is checked against bytes forwarded before it", async () => {
    const c = computer();
    // The host's header, kept: replaying it after the sleep proves the object slept (its nonce
    // memory is gone), a known gap of §1.15 used here as the probe.
    const header = admitHeader({ key: c.key, origin: `https://${hostName(c)}`, minute: minuteNow(), knock: c.knock, instance: c.instance }).header;
    const host = new Host(relay, c, { header });
    await host.opened;
    const { guest, data } = await pair(relay, host, c);
    host.close(1000);
    await host.closed;

    // Forward 5 × 65,535 bytes (one 256 KiB boundary crossed), and hold the receipt.
    const chunk = Buffer.alloc(65535, 5);
    for (let i = 0; i < 5; i++) data.send(chunk);
    for (let i = 0; i < 100 && guest.received < 5 * 65535; i++) await sleep(20);
    assert.equal(guest.received, 5 * 65535);

    await sleep(SLEEP_MS);
    const replay = new Host(relay, c, { header });
    await replay.opened; // admitted: the object woke with no memory of the nonce
    replay.close(1000);
    await replay.closed;

    // The receipt names bytes forwarded before the sleep: valid only if `fwd` came back.
    guest.send("ack " + guest.received);
    let closed: { code: number; reason: string } | null = null;
    void guest.closed.then((x) => (closed = x));
    // Then fill to the cap without receipts: the close must come at the cap counted from that
    // receipt, so the counters went on from their restored values.
    const acked = guest.received;
    while (!closed && guest.received - acked < CAP + MiB) {
      data.send(chunk);
      await sleep(1);
    }
    for (let i = 0; i < 100 && !closed; i++) await sleep(20);
    assert.deepEqual(closed, { code: 4006, reason: "backlog retry=5" });
    const backlog = guest.received - acked;
    assert.ok(backlog <= CAP && backlog > CAP - 2 * 65535, `closed at ${backlog} past the receipt`);
  });
});

describe("cloudflare build: settings and the binding across restarts", () => {
  let relay: Relay;
  const HOST = "relay.example.workers.dev";
  const ORIGIN = `https://${HOST}`;
  const OTHER = "a different owner secret, also 32+ bytes";
  const owner = (secret: string, extra: Record<string, string> = {}) => ({ MODE: "owner", ADMIT_SECRET: secret, IP_RATE: "1000000", ...extra });
  const version = async () => JSON.parse((await get(relay, HOST, "/version")).text);
  before(async () => (relay = await startRelay(owner(SECRET))));
  after(() => relay.stop());

  const a = computer();

  it("binds, then keeps the binding through a restart with new settings", async () => {
    const h = new Host(relay, a, { host: HOST, origin: ORIGIN, secret: SECRET });
    await h.opened;
    assert.equal((await version()).slot, a.slot);
    h.close();
    await relay.restart(owner(SECRET, { COMMIT: "second", RATE: String(4 * MiB) }));
    const v = await version();
    assert.equal(v.slot, a.slot);
    assert.equal(v.commit, "second");
    assert.equal(v.rate, 4 * MiB);
  });

  it("a changed secret refuses the old one and admits the new, on the same binding", async () => {
    await relay.restart(owner(OTHER));
    const r = await new Host(relay, a, { host: HOST, origin: ORIGIN, secret: SECRET }).refused;
    assert.equal(`${r.status} ${r.reason}`, "401 secret");
    const h = new Host(relay, a, { host: HOST, origin: ORIGIN, secret: OTHER });
    await h.opened;
    const p = await pair(relay, h, a, HOST);
    for (const s of [p.guest, p.data, h]) s.close();
  });

  it("drain takes effect on restart, and lifting it finds the binding unchanged", async () => {
    await relay.restart(owner(OTHER, { DRAIN: "1" }));
    const h = new Host(relay, a, { host: HOST, origin: ORIGIN, secret: OTHER });
    await h.opened;
    assert.deepEqual(await h.closedWithin(), { code: 4007, reason: "drained" });
    await relay.restart(owner(OTHER));
    assert.equal((await version()).slot, a.slot);
  });
});
