// SPDX-License-Identifier: AGPL-3.0-or-later
// §1.9, §1.11, §1.12: drain, owner mode, unconfigured, the single layout's binding, and the switch
// that refuses new slots.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { computer, dial, DOMAIN, get, Guest, Host, hostName, OPEN_WILDCARD, pair, SECRET, Sock, startRelay, type Computer, type Relay } from "../src/harness.ts";

const FAST = { TEST_TIMESCALE: "10", IP_RATE: "1000000" };

describe("drain at the front", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...FAST, MODE: "open", DOMAIN, DRAIN: "1" })));
  after(() => relay.stop());

  it("every upgrade is accepted, then closed 4007 drained", async () => {
    const c = computer();
    for (const protocol of ["r1", "r2"] as const) {
      const host = new Host(relay, c, { protocol });
      const guest = new Guest(relay, hostName(c), null, protocol);
      for (const s of [host, guest, dial(relay, hostName(c), "x", protocol)]) {
        await s.opened;
        assert.deepEqual(await s.closedWithin(), { code: 4007, reason: "drained" });
        assert.ok(!s.pending().includes("admitted"));
      }
    }
  });

  it("/version, /r1/state and the loader answer with drained: true", async () => {
    const c = computer();
    assert.equal(JSON.parse((await get(relay, hostName(c), "/version")).text).drained, true);
    assert.equal(JSON.parse((await get(relay, hostName(c), "/r1/state")).text).drained, true);
    assert.equal((await get(relay, hostName(c), "/")).status, 200);
  });
});

describe("owner mode, wildcard", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET })));
  after(() => relay.stop());

  it("refuses a wrong or missing secret with 401 secret", async () => {
    const c = computer();
    for (const secret of [undefined, SECRET + "x", SECRET.slice(0, -1), SECRET + "\n"]) {
      const r = await new Host(relay, c, { secret }).refused;
      assert.equal(`${r.status} ${r.reason}`, "401 secret", JSON.stringify(secret));
    }
  });

  it("admits the right secret, and any number of computers on their own slots", async () => {
    const a = computer();
    const b = computer();
    const ha = new Host(relay, a, { secret: SECRET });
    const hb = new Host(relay, b, { secret: SECRET });
    await ha.opened;
    await hb.opened;
    const p = await pair(relay, hb, b);
    for (const s of [p.guest, p.data, ha, hb]) s.close();
  });

  it("/version says owner, wildcard, no slot", async () => {
    const v = JSON.parse((await get(relay, hostName(computer()), "/version")).text);
    assert.equal(v.mode, "owner");
    assert.equal(v.layout, "wildcard");
    assert.equal(v.slot, null);
  });
});

describe("a missing MODE means owner mode", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay({ ...FAST, DOMAIN, ADMIT_SECRET: SECRET })));
  after(() => relay.stop());

  it("refuses a host without the secret", async () => {
    const r = await new Host(relay, computer()).refused;
    assert.equal(`${r.status} ${r.reason}`, "401 secret");
    const v = JSON.parse((await get(relay, hostName(computer()), "/version")).text);
    assert.equal(v.mode, "owner");
    assert.equal(v.configured, true);
  });
});

const unconfigured: [string, Record<string, string>][] = [
  ["owner mode with no secret", { DOMAIN }],
  ["a secret under 32 bytes", { DOMAIN, ADMIT_SECRET: "x".repeat(31) }],
  ["an unknown mode", { DOMAIN, MODE: "public", ADMIT_SECRET: SECRET }],
  ["a cap below the floor", { DOMAIN, MODE: "open", CAP: String(2.5 * 1024 * 1024 - 1) }],
  ["open mode on a single origin", { MODE: "open" }],
];
for (const [name, env] of unconfigured) {
  describe(`unconfigured: ${name}`, () => {
    let relay: Relay;
    before(async () => (relay = await startRelay({ ...FAST, ...env })));
    after(() => relay.stop());

    it("refuses admission 503 unconfigured; closes a guest 4003 unconfigured; answers /version, /r1/state and the loader", async () => {
      const c = computer();
      const host = env.DOMAIN ? hostName(c) : "relay.example";
      const h = await new Host(relay, c, { host, origin: `https://${host}`, secret: env.ADMIT_SECRET }).refused;
      assert.equal(`${h.status} ${h.reason}`, "503 unconfigured");
      const d = await dial(relay, host, "x").refused;
      assert.equal(`${d.status} ${d.reason}`, "503 unconfigured");
      const g = new Guest(relay, host, c.knock);
      await g.opened;
      assert.deepEqual(await g.closedWithin(), { code: 4003, reason: "unconfigured" });
      assert.equal(JSON.parse((await get(relay, host, "/version")).text).configured, false);
      assert.equal(JSON.parse((await get(relay, host, "/r1/state")).text).configured, false);
      assert.equal((await get(relay, host, "/")).status, 200);
      assert.equal((await get(relay, host, "/elsewhere")).status, 503);
    });
  });
}

describe("single layout (owner mode, one origin)", () => {
  let relay: Relay;
  const HOST = "relay.example.workers.dev";
  const ORIGIN = `https://${HOST}`;
  const as = (c: Computer, o: { rebind?: string | null; secret?: string } = {}) =>
    new Host(relay, c, { host: HOST, origin: ORIGIN, secret: o.secret ?? SECRET, rebind: o.rebind });
  const version = async () => JSON.parse((await get(relay, HOST, "/version")).text);
  before(async () => (relay = await startRelay({ ...FAST, MODE: "owner", ADMIT_SECRET: SECRET })));
  after(() => relay.stop());

  const a = computer();
  const b = computer();
  const z = computer();

  it("starts unbound; the first admitted slot takes the binding", async () => {
    let v = await version();
    assert.equal(v.layout, "single");
    assert.equal(v.slot, null);
    const h = as(a);
    await h.opened;
    v = await version();
    assert.equal(v.slot, a.slot);
    const p = await pair(relay, h, a, HOST);
    for (const s of [p.guest, p.data]) s.close();
    h.close();
  });

  it("another slot without a rebind: 403 not-this-relay", async () => {
    const r = await as(b).refused;
    assert.equal(`${r.status} ${r.reason}`, "403 not-this-relay");
  });

  it("a rebind whose expected slot doesn't match: 409 conflict, and the current host still serves a guest", async () => {
    const h = as(a);
    await h.opened;
    const r = await as(b, { rebind: z.slot }).refused;
    assert.equal(`${r.status} ${r.reason}`, "409 conflict");
    const r2 = await as(b, { rebind: "" }).refused;
    assert.equal(`${r2.status} ${r2.reason}`, "409 conflict");
    assert.equal((await version()).slot, a.slot);
    const p = await pair(relay, h, a, HOST);
    for (const s of [p.guest, p.data, h]) s.close();
  });

  // The minute of the move below, which the next tests count from: computed once, so a minute
  // boundary crossed between tests can't make "a minute before" the binding's own minute.
  let moved = 0;

  it("a rebind from the bound slot moves it; the old slot's sockets close 4003 rebound", async () => {
    const h = as(a);
    await h.opened;
    const p = await pair(relay, h, a, HOST);
    // a later minute than the first binding's, so the next tests can move it within one minute
    const { minuteNow } = await import("../src/r1.ts");
    moved = minuteNow() + 1;
    const hb = new Host(relay, b, { host: HOST, origin: ORIGIN, secret: SECRET, rebind: a.slot, minute: moved });
    await hb.opened;
    assert.deepEqual(await h.closedWithin(), { code: 4003, reason: "rebound" });
    assert.deepEqual(await p.guest.closedWithin(), { code: 4003, reason: "rebound" });
    assert.equal((await version()).slot, b.slot);
    // a retry of the same rebind is acknowledged (already bound to this slot)
    const again = new Host(relay, b, { host: HOST, origin: ORIGIN, secret: SECRET, rebind: a.slot, minute: moved });
    await again.opened;
    const q = await pair(relay, again, b, HOST);
    for (const s of [q.guest, q.data, again, hb]) s.close();
  });

  it("a rebind admission from a minute before the binding's last move: 409 replay", async () => {
    const r = await new Host(relay, a, { host: HOST, origin: ORIGIN, secret: SECRET, rebind: b.slot, minute: moved - 1 }).refused;
    assert.equal(`${r.status} ${r.reason}`, "409 replay");
  });

  it("fresh rebinds in the binding's last-move minute pass; a replay of one doesn't, even after a restart", async () => {
    const { admitHeader } = await import("../src/r1.ts");
    const minute = moved; // the last move's minute (above)
    const move = (c: Computer, from: string) =>
      admitHeader({ key: c.key, origin: ORIGIN, minute, knock: c.knock, instance: c.instance, rebind: from, secret: SECRET }).header;
    const toA = move(a, b.slot);
    const ha = new Host(relay, a, { host: HOST, header: toA });
    await ha.opened;
    assert.equal((await version()).slot, a.slot);
    const hb = new Host(relay, b, { host: HOST, header: move(b, a.slot) });
    await hb.opened;
    assert.deepEqual(await ha.closedWithin(), { code: 4003, reason: "rebound" });
    assert.equal((await version()).slot, b.slot);
    // the b→a move replayed: refused, and nothing moves
    const r = await new Host(relay, a, { host: HOST, header: toA }).refused;
    assert.equal(`${r.status} ${r.reason}`, "409 replay");
    hb.close();
    await hb.closed;
    // the nonce memory is gone after a restart; the binding's own list still knows the move
    await relay.restart();
    const again = await new Host(relay, a, { host: HOST, header: toA }).refused;
    assert.equal(`${again.status} ${again.reason}`, "409 replay");
    assert.equal((await version()).slot, b.slot);
  });

  it("the binding survives a restart", async () => {
    await relay.restart();
    assert.equal((await version()).slot, b.slot);
  });

  it("guests on a single origin belong to the bound slot", async () => {
    const h = as(b);
    await h.opened;
    const p = await pair(relay, h, b, HOST);
    const wrong = new Guest(relay, HOST, a.knock);
    assert.equal((await wrong.closedWithin()).code, 4002);
    for (const s of [p.guest, p.data, h]) s.close();
  });

  it("a stranger's socket on a single origin gets nothing", async () => {
    const s = new Sock(relay, HOST, "/r1/host", {});
    assert.equal((await s.refused).status, 400);
  });
});

describe("no new slots (NO_NEW_SLOTS=1, wildcard)", () => {
  let relay: Relay;
  before(async () => (relay = await startRelay(OPEN_WILDCARD)));
  after(() => relay.stop());
  const version = async (c: Computer) => JSON.parse((await get(relay, hostName(c), "/version")).text);

  it("a slot admitted before carries on; a new slot's host is refused 503 new-slots; lifting it admits the new one", async () => {
    const known = computer();
    const fresh = computer();
    const h = new Host(relay, known);
    await h.opened;
    h.close();
    await h.closed;
    assert.equal((await version(known)).newSlots, true);

    await relay.restart({ ...OPEN_WILDCARD, NO_NEW_SLOTS: "1" });
    assert.equal((await version(known)).newSlots, false);
    const again = new Host(relay, known);
    await again.opened;
    const p = await pair(relay, again, known);
    // Refused, and the refusal doesn't make it known: a second try is refused too.
    for (const _ of [1, 2]) {
      const r = await new Host(relay, fresh).refused;
      assert.equal(`${r.status} ${r.reason}`, "503 new-slots");
    }
    for (const s of [p.guest, p.data, again]) s.close();

    await relay.restart(OPEN_WILDCARD);
    const now = new Host(relay, fresh);
    await now.opened;
    now.close();
  });
});

describe("no new slots is ignored in the single layout", () => {
  let relay: Relay;
  const HOST = "relay.example.workers.dev";
  before(async () => (relay = await startRelay({ ...FAST, MODE: "owner", ADMIT_SECRET: SECRET, NO_NEW_SLOTS: "1" })));
  after(() => relay.stop());

  it("an unbound relay takes its first slot, and /version says newSlots: true", async () => {
    const c = computer();
    const h = new Host(relay, c, { host: HOST, origin: `https://${HOST}`, secret: SECRET });
    await h.opened;
    const v = JSON.parse((await get(relay, HOST, "/version")).text);
    assert.equal(v.layout, "single");
    assert.equal(v.slot, c.slot);
    assert.equal(v.newSlots, true);
    h.close();
  });
});

describe("DENY_SLOTS", () => {
  let relay: Relay;
  const denied = computer();
  const other = computer();
  const pasted = computer();
  // As an operator pastes them: a bare slot, a hostname in capitals, a URL with a path.
  before(async () => (relay = await startRelay({ ...OPEN_WILDCARD, DENY_SLOTS: `${"b".repeat(26)}, ${hostName(denied).toUpperCase()}\nhttps://${hostName(pasted)}/r1/host` })));
  after(() => relay.stop());

  it("a denied slot answers 403 denied on every path, the loader's page included; a guest is closed 4003 denied", async () => {
    for (const c of [denied, pasted]) {
      for (const path of ["/", "/version", "/r1/state", "/r1/host", "/r2/host", "/loader/loader.js"]) {
        const a = await get(relay, hostName(c), path);
        assert.equal(`${a.status} ${a.headers.get("novadeck-tunnel-reason")}`, "403 denied", path);
      }
      for (const protocol of ["r1", "r2"] as const) {
        for (const s of [new Host(relay, c, { protocol }), dial(relay, hostName(c), "x", protocol)]) {
          const r = await s.refused;
          assert.equal(`${r.status} ${r.reason}`, "403 denied");
        }
        // A browser sees nothing of an HTTP refusal, so the guest hears it in a close.
        const g = new Guest(relay, hostName(c), null, protocol);
        await g.opened;
        assert.deepEqual(await g.closedWithin(), { code: 4003, reason: "denied" });
      }
    }
  });

  it("every other slot works as before", async () => {
    const host = new Host(relay, other);
    await host.opened;
    const { guest, data } = await pair(relay, host, other);
    guest.close();
    data.close();
    host.close();
  });

  it("the single layout ignores it", async () => {
    const single = await startRelay({ ...FAST, MODE: "owner", ADMIT_SECRET: SECRET, DENY_SLOTS: "not a slot" });
    try {
      assert.equal(JSON.parse((await get(single, "relay.example", "/version")).text).configured, true);
    } finally {
      await single.stop();
    }
  });

  it("an entry that isn't slot-shaped leaves the relay unconfigured", async () => {
    const bad = await startRelay({ ...OPEN_WILDCARD, DENY_SLOTS: "not-a-slot" });
    try {
      assert.equal(JSON.parse((await get(bad, hostName(other), "/version")).text).configured, false);
    } finally {
      await bad.stop();
    }
  });
});
