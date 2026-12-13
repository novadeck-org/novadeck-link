// SPDX-License-Identifier: AGPL-3.0-or-later
// Half-open pairs (design §8; PROTOCOL §1.7 "Ending a pair", §1.4 "Liveness"). One half of a pair
// goes away without a close frame, while the slot is busy or hibernated; the other half must be
// told `4008 lost`, and an unrelated pair in the same slot must not notice. Then a frozen peer
// (a phone that stops answering without closing: the relay may learn late, P5 saw 9-16 minutes)
// and a host whose control socket goes silent and comes back on the same socket.
import { Live, Slot, expect, sleep, splice, valveFor, type Ctx } from "../lib.ts";
import { b64u } from "../../../contract-tests/src/v1.ts";

async function lostHalf(ctx: Ctx, victim: "guest" | "data", busy: boolean): Promise<Record<string, unknown>> {
  const slot = new Slot(ctx.target);
  const host = await slot.hostUp();
  const a = await Live.open(slot, host);
  const b = await Live.open(slot, host);
  try {
    if (busy) {
      a.busy();
      await sleep(3000);
    } else {
      await sleep(ctx.flags.num("hibernate-wait", 20) * 1000);
    }
    const t0 = Date.now();
    (victim === "guest" ? a.guest : a.data).vanish();
    const peer = victim === "guest" ? a.data : a.guest;
    const c = await peer.closedWithin(ctx.flags.num("lost-within", 20) * 1000);
    expect(c, `the other half was not told within ${ctx.flags.num("lost-within", 20)} s`);
    expect(c.code === 4008, `the other half got ${c.code} ${c.reason}, want 4008 lost`);
    const toldMs = c.at - t0;
    const rtt = await b.rtt();
    host.send("ping");
    expect((await host.text()) === "pong", "control socket stopped answering");
    return { toldMs, reason: c.reason, unrelatedRttMs: rtt };
  } finally {
    a.stop();
    b.stop();
    if (host.open) host.vanish();
  }
}

async function frozenGuest(ctx: Ctx): Promise<Record<string, unknown>> {
  const slot = new Slot(ctx.target);
  const valve = await valveFor(ctx.target);
  const host = await slot.hostUp();
  const a = await splice(slot, host, { guest: { via: valve } });
  const other = await splice(slot, host);
  const b = new Live(slot, host, other.guest, other.data);
  const waitS = ctx.flags.num("frozen-wait", 90);
  try {
    valve.freeze();
    const t0 = Date.now();
    // The host side keeps sending, as a runner would into a phone that has gone quiet.
    const iv = setInterval(() => a.data.open && a.data.send(Buffer.alloc(100, 1)), 2000);
    const rtts: number[] = [];
    const end = Date.now() + waitS * 1000;
    while (Date.now() < end && a.data.open) {
      rtts.push(await b.rtt());
      await sleep(5000);
    }
    clearInterval(iv);
    const c = a.data.info;
    if (c) expect(c.code === 4008, `the host's data socket got ${c.code} ${c.reason}, want 4008`);
    // Whether the relay told it inside the window is a fact (the endpoints' heartbeat covers the rest).
    return { toldAfterMs: c ? c.at - t0 : null, waitedS: waitS, unrelatedRttMaxMs: Math.max(0, ...rtts), unrelatedProbes: rtts.length };
  } finally {
    a.guest.vanish();
    a.data.vanish();
    b.stop();
    host.vanish();
    valve.close();
  }
}

/** A control socket that sends no `ping` past the 45 s live window, then pings on the same socket. */
async function silentHost(ctx: Ctx): Promise<Record<string, unknown>> {
  const slot = new Slot(ctx.target);
  const host = slot.host();
  await host.opened;
  expect((await host.text()) === "admitted", "host was not admitted");
  const silentS = ctx.flags.num("silent", 50);
  await sleep(silentS * 1000);
  const guest = slot.guest();
  await guest.opened;
  guest.send("open " + b64u(slot.knock));
  try {
    const first = await guest.text(10_000);
    expect(first === "waiting", `a guest knocking at +${silentS} s got "${first}", want waiting (the host is not live)`);
    const t0 = Date.now();
    host.send("ping");
    expect((await host.text()) === "pong", "no pong");
    let open = await host.text(30_000);
    while (!open.startsWith("open ")) open = await host.text(30_000);
    const servedMs = Date.now() - t0;
    expect(servedMs < 15_000, `the waiting guest was served ${servedMs} ms after the host's first ping, want within about 10 s`);
    const data = slot.data(open.slice(5));
    await data.opened;
    expect((await data.text()).startsWith("ready "), "data got no ready");
    expect((await guest.text()) === "ready host=" + b64u(slot.knock), "guest got no ready");
    data.vanish();
    return { silentS, servedMs };
  } finally {
    guest.vanish();
    host.vanish();
  }
}

export async function halfOpen(ctx: Ctx): Promise<void> {
  for (const busy of [true, false])
    for (const victim of ["guest", "data"] as const) {
      const state = busy ? "busy" : "hibernated";
      const f = await ctx.step(`${victim} vanishes (1006), slot ${state}`, () => lostHalf(ctx, victim, busy));
      ctx.note(`${victim}-${state}`, f);
    }
  await ctx.step("a guest freezes (no FIN, no answer)", () => frozenGuest(ctx));
  await ctx.step("a host goes silent past 45 s, then pings on the same socket", () => silentHost(ctx));
}

