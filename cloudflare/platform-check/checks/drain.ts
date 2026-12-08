// SPDX-License-Identifier: AGPL-3.0-or-later
// Drain, per class of socket (design §3 "Draining"; PROTOCOL §1.11; P5's watch.js). Sockets of each
// class are set up, DRAIN=1 is deployed (deferred; --forced for a forced update), and each class
// is watched from the moment the deploy returns:
//
//   new connections            guest, host and data upgrades are accepted and closed 4007 by the
//                              front within seconds; /version and /r1/state say drained
//   busy slot, pair + pending  the busy pair keeps forwarding on old code until Cloudflare's reset
//   guest                      drops it with 1006 (60-360 s deferred, within 90 s forced); the
//                              guest waiting in the same slot ends 4007 or 1006 in the same window
//   hibernated pair            closed 4007, both sides, at its next message
//   waiting guest (own slot)   closed 4007 (not 4000) at the object's next event or alarm: its
//                              10-minute deadline, so this step lasts about 11 minutes
//   control-only host          never closed (auto-answered pings don't wake the object); new
//                              guests on its slot are refused at the front with 4007
// Then DRAIN=0 is deployed and a fresh pair must work within 3 minutes.
import { Live, Slot, b64uKnock, expect, firstEnd, frontShows, hibernateWaitMs, mustDeployer, platform, randomCommit, sleep, until, type Ctx, type Sock } from "../lib.ts";

async function newConnections(ctx: Ctx): Promise<Record<string, unknown>> {
  const s = new Slot(ctx.target);
  let facts: Record<string, unknown> = {};
  const ok = await until(async () => {
    const g = s.guest();
    await g.opened.catch(() => {});
    const c = await g.closedWithin(5000);
    if (!c || c.code !== 4007) return false;
    const h = s.host();
    await h.opened.catch(() => {});
    const ch = await h.closedWithin(5000);
    const dt = s.data("x".repeat(43));
    await dt.opened.catch(() => {});
    const cd = await dt.closedWithin(5000);
    const v = await s.version();
    const st = JSON.parse((await s.get("/r1/state")).body) as { drained: boolean };
    facts = { guest: `${c.code} ${c.reason}`, host: ch ? `${ch.code} ${ch.reason}` : "open", data: cd ? `${cd.code} ${cd.reason}` : "open", versionDrained: v.drained, stateDrained: st.drained };
    return ch?.code === 4007 && cd?.code === 4007 && v.drained === true && st.drained === true;
  }, ctx.flags.num("new-conn-wait", 60) * 1000, 2000);
  expect(ok, "new connections were not all refused with 4007 within the wait: " + JSON.stringify(facts));
  return facts;
}

export async function drain(ctx: Ctx): Promise<void> {
  const d = mustDeployer(ctx);
  const forced = ctx.flags.has("forced");
  const base = randomCommit("a");
  await ctx.step("deploy the starting build, DRAIN=0 (forced)", async () => {
    const r = await d.run("up", ["--commit", base, "--drain", "0", "--forced"]);
    expect((await frontShows(new Slot(ctx.target), base, r.endedAt, 180_000)) !== null, "the front never showed " + base);
    await sleep(ctx.flags.num("settle", 60) * 1000);
    return { commit: base };
  });

  const kit = await ctx.step("set up each class", async () => {
    const busySlot = new Slot(ctx.target);
    const busyHost = await busySlot.hostUp();
    const busy = await Live.open(busySlot, busyHost);
    busy.busy(250);
    // The host's control socket goes (pairs are independent of it); a guest then waits in the busy slot.
    busyHost.ws.close(1000, "platform-check");
    await busyHost.closed;
    const pending = busySlot.guest();
    await pending.opened;
    pending.send("knock " + b64uKnock(busySlot));
    expect((await pending.text()) === "waiting", "the pending guest was not told waiting");
    const hib = await Live.open(new Slot(ctx.target));
    const wSlot = new Slot(ctx.target);
    const waiter = wSlot.guest();
    await waiter.opened;
    waiter.send("knock " + b64uKnock(wSlot));
    expect((await waiter.text()) === "waiting", "the lone guest was not told waiting");
    const ctlSlot = new Slot(ctx.target);
    const ctl = await ctlSlot.hostUp();
    const ping = setInterval(() => ctl.open && ctl.send("ping"), 30_000);
    // Probe now, then leave it idle: a probe right before the deploy would wake the object.
    expect((await hib.rtt()) >= 0, "the hibernated pair does not echo before the drain");
    await sleep(hibernateWaitMs(ctx));
    return { busy, pending, hib, waiter, ctl, ctlSlot, ping };
  });

  try {
    const next = randomCommit("drain");
    const dep = await ctx.step(`deploy DRAIN=1${forced ? " (forced)" : ""}`, async () => {
      const r = await d.run("up", ["--commit", next, "--drain", "1", ...(forced ? ["--forced"] : [])]);
      return { r, commit: next };
    });
    const t0 = dep.r.endedAt;
    const limitS = forced ? ctx.flags.num("forced-limit", 90) : ctx.flags.num("deferred-limit", 360);
    const minS = forced ? 0 : ctx.flags.num("deferred-min", 60);
    const waiterS = ctx.flags.num("waiter-wait", 660);

    const parts: Promise<unknown>[] = [
      ctx.step("new connections: refused 4007 at the front", () => newConnections(ctx)),
      ctx.step("hibernated pair: closed 4007 at its next message", async () => {
        await frontShows(new Slot(ctx.target), next, t0, 180_000);
        const start = Date.now();
        const stop = await until(async () => {
          if (kit.hib.alive) kit.hib.guest.send(Buffer.alloc(32));
          return !kit.hib.alive;
        }, 60_000, 3000);
        expect(stop, "the hibernated pair was still open 60 s after messages on a drained build");
        const g = kit.hib.guest.info!;
        const dsock = await kit.hib.data.closedWithin(10_000);
        platform(ctx, g.code === 4007 && dsock?.code === 4007, `the pair ended guest ${g.code} ${g.reason}, data ${dsock?.code} ${dsock?.reason}, want 4007 on both`);
        return { afterMs: g.at - t0, guest: `${g.code} ${g.reason}`, data: dsock ? `${dsock.code} ${dsock.reason}` : null, firstMessageAfterMs: start - t0 };
      }),
      ctx.step("busy slot: the pair drops at the reset, the pending guest ends with it", async () => {
        const ended = await until(() => !kit.busy.alive, limitS * 1000, 500);
        platform(ctx, ended, `the busy pair was still up ${limitS} s after the deploy`);
        const at = firstEnd(kit.busy.guest, kit.busy.data);
        const c = kit.busy.guest.info ?? kit.busy.data.info;
        platform(ctx, !ended || (c && (c.code === 1006 || c.code === 4008 || c.code === 4007)), `the busy pair ended ${c?.code} ${c?.reason}, want a reset (1006)`);
        platform(ctx, !ended || (at !== null && (at - t0) / 1000 >= minS), `the busy pair dropped ${at ? (at - t0) / 1000 : "?"} s after the deploy, earlier than ${minS} s`);
        const p = await kit.pending.closedWithin(Math.max(1000, limitS * 1000 - (Date.now() - t0)));
        platform(ctx, p && (p.code === 4007 || p.code === 1006), `the pending guest ended ${p?.code} ${p?.reason}, want 4007 or 1006`);
        return { pairEnd: kit.busy.ends(), pairEndedAfterS: at ? (at - t0) / 1000 : null, pendingGuest: p ? `${p.code} ${p.reason}` : "still open", pendingAfterS: p ? (p.at - t0) / 1000 : null };
      }),
      ctx.step(`waiting guest on its own slot: closed 4007 within ${waiterS} s (its 10-minute alarm)`, async () => {
        const c = await kit.waiter.closedWithin(waiterS * 1000);
        expect(c, `the waiting guest was still open ${waiterS} s after the deploy`);
        platform(ctx, c.code === 4007, `the waiting guest ended ${c.code} ${c.reason}, want 4007 (not 4000 offline)`);
        return { code: c.code, reason: c.reason, afterS: (c.at - t0) / 1000 };
      }),
    ];
    const results = await Promise.allSettled(parts);

    await ctx.step("control-only host: still connected and answering, its slot refuses new guests with 4007", async () => {
      platform(ctx, kit.ctl.open, `the control-only host was closed: ${kit.ctl.info?.code} ${kit.ctl.info?.reason}`);
      let pong = "";
      if (kit.ctl.open) {
        kit.ctl.inbox.length = 0;
        kit.ctl.send("ping");
        pong = await kit.ctl.text(5000).catch(() => "");
        platform(ctx, pong === "pong", "the control-only host got " + pong);
      }
      const g = kit.ctlSlot.guest();
      await g.opened.catch(() => {});
      const c = await g.closedWithin(5000);
      expect(c && c.code === 4007, `a new guest on the control-only slot got ${c?.code} ${c?.reason}, want 4007`);
      return { stillOpen: kit.ctl.open, newGuest: `${c.code} ${c.reason}` };
    });
    const failed = results.filter((r) => r.status === "rejected");
    expect(failed.length === 0, `${failed.length} class(es) failed (see steps)`);

    await ctx.step("undrain (DRAIN=0): a fresh pair works within 3 minutes", async () => {
      const r = await d.run("up", ["--commit", randomCommit("undrain"), "--drain", "0"]);
      let last = "";
      const ok = await until(async () => {
        try {
          const l = await Live.open(new Slot(ctx.target));
          const ms = await l.rtt();
          l.stop();
          return ms >= 0;
        } catch (e) {
          last = String(e);
          return false;
        }
      }, 180_000, 3000);
      expect(ok, "no pair worked within 3 minutes of the undrain: " + last);
      return { afterMs: Date.now() - r.endedAt };
    });
  } finally {
    clearInterval(kit.ping);
    kit.busy.stop();
    kit.hib.stop();
    for (const s of [kit.pending, kit.waiter, kit.ctl] as Sock[]) if (s.ws.readyState <= 1) s.vanish();
  }
}
