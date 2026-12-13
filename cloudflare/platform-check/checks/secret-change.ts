// SPDX-License-Identifier: AGPL-3.0-or-later
// A changed owner secret (design §3 "Versioning"; PROTOCOL §1.11). The deployment runs in owner mode.
// Hosts sit on a hibernated slot (a pair, idle), on a control-only hibernated slot and on a busy
// one (a pair with steady traffic); then the secret changes, through the deployer. Expected:
//   - the front enforces the new secret on fresh admissions soon after (the old one: 401 secret);
//   - hibernated slot: at its next event (a guest's knock is one) the control socket is closed
//     4003 `secret`, the pair's data socket 4003 `secret` and its guest 4000 `offline`;
//   - busy slot: the old build keeps forwarding until Cloudflare's reset drops it with 1006,
//     within 300 s (we allow 360); the host's readmission may be refused with the correct new
//     secret until then;
//   - each host then readmits with the new secret and pairs again, and the old secret stays refused.
import { Live, Slot, b64uKnock, expect, hibernateWaitMs, mustDeployer, platform, randomCommit, sleep, until, type Ctx, type Sock } from "../lib.ts";
import { randomBytes } from "node:crypto";

async function admits(slot: Slot, secret: string): Promise<string> {
  const h = slot.host({ secret });
  try {
    await h.opened;
    return await h.text();
  } catch (e) {
    return String(e).replace(/^Error: /, "");
  } finally {
    h.vanish();
  }
}

/** Knock on the slot until `done`, so an object that hibernated has events to wake on. */
async function nudge(slot: Slot, done: () => boolean, ms: number): Promise<boolean> {
  const guests: Sock[] = [];
  try {
    return await until(async () => {
      if (done()) return true;
      const g = slot.guest();
      guests.push(g);
      await g.opened.catch(() => {});
      if (g.open) g.send("open " + b64uKnock(slot));
      await sleep(2000);
      return done();
    }, ms, 3000);
  } finally {
    for (const g of guests) if (g.ws.readyState <= 1) g.vanish();
  }
}

export async function secretChange(ctx: Ctx): Promise<void> {
  const d = mustDeployer(ctx);
  const A = randomBytes(33).toString("base64url");
  const B = randomBytes(33).toString("base64url");
  const base = randomCommit("a");
  await ctx.step("deploy owner mode with secret A (forced), settle", async () => {
    const r = await d.run("up", ["--commit", base, "--mode", "owner", "--forced"]);
    await d.run("secret", [], A);
    const probe = new Slot(ctx.target, A);
    const ok = await until(async () => (await admits(probe, A)) === "admitted", 180_000, 3000);
    expect(ok, "no host was admitted with secret A within 3 minutes");
    expect((await admits(new Slot(ctx.target, B), B)).startsWith("refused 401"), "a wrong secret was not refused 401");
    await sleep(ctx.flags.num("settle", 60) * 1000);
    return { deployMs: r.endedAt - r.startedAt };
  });

  const hSlot = new Slot(ctx.target, A);
  const pSlot = new Slot(ctx.target, A);
  const bSlot = new Slot(ctx.target, A);
  const hib = await Live.open(hSlot);
  const ctl = await pSlot.hostUp();
  const busy = await Live.open(bSlot);
  busy.busy(250);
  try {
    // Probe now, then leave it idle: a probe right before the change would wake the object.
    expect((await hib.rtt()) >= 0, "the hibernated pair does not echo before the change");
    await sleep(hibernateWaitMs(ctx));
    const t0 = await ctx.step("change the secret to B", async () => {
      const r = await d.run("secret", [], B);
      const fresh = new Slot(ctx.target, B);
      const oldSlot = new Slot(ctx.target, A);
      let lastOld = "";
      const ok = await until(async () => {
        lastOld = await admits(oldSlot, A);
        return (await admits(fresh, B)) === "admitted" && lastOld.startsWith("refused 401");
      }, 180_000, 3000);
      expect(ok, `the front still admits the old secret or refuses the new (old: ${lastOld})`);
      return { at: r.endedAt, frontEnforcesAfterMs: Date.now() - r.endedAt };
    });

    const events = ctx.flags.num("event-wait", 120) * 1000;
    await ctx.step("hibernated slot: closed at its next event, control and pair", async () => {
      await nudge(hSlot, () => !hib.host.open && !hib.data.open && !hib.guest.open, events);
      const h = hib.host.info, dd = hib.data.info, g = hib.guest.info;
      platform(ctx, h?.code === 4003 && h.reason.startsWith("secret"), `the control socket ended ${h?.code} ${h?.reason}, want 4003 secret`);
      platform(ctx, dd?.code === 4003 && dd.reason.startsWith("secret"), `the data socket ended ${dd?.code} ${dd?.reason}, want 4003 secret`);
      platform(ctx, g?.code === 4000, `the guest ended ${g?.code} ${g?.reason}, want 4000 offline`);
      expect(h && dd && g, "a socket on the hibernated slot was still open after events: " + JSON.stringify(hib.ends()));
      return { control: `${h.code} ${h.reason}`, data: `${dd.code} ${dd.reason}`, guest: `${g.code} ${g.reason}`, afterMs: h.at - t0.at };
    });
    await ctx.step("control-only hibernated slot: control closed 4003 secret at its next event", async () => {
      await nudge(pSlot, () => !ctl.open, events);
      platform(ctx, ctl.info?.code === 4003 && ctl.info.reason.startsWith("secret"), `the control socket ended ${ctl.info?.code} ${ctl.info?.reason}, want 4003 secret`);
      expect(!ctl.open, "the control-only host was still connected after events");
      return { control: `${ctl.info!.code} ${ctl.info!.reason}` };
    });
    await ctx.step("the hibernated slot's host readmits with B and pairs; A stays refused", async () => {
      hSlot.secret = B;
      let lastErr = "";
      const l = await (async () => {
        const end = Date.now() + 120_000;
        while (Date.now() < end) {
          try {
            return await Live.open(hSlot);
          } catch (e) {
            lastErr = String(e);
            await sleep(3000);
          }
        }
        return null;
      })();
      expect(l, "no pairing with the new secret within 2 minutes: " + lastErr);
      const rtt = await l.rtt();
      l.stop();
      hSlot.secret = A;
      const old = await admits(hSlot, A);
      expect(old.startsWith("refused 401") && old.includes("secret"), "the old secret got: " + old);
      return { rttMs: rtt, oldSecret: old };
    });

    const limitS = ctx.flags.num("deferred-limit", 360);
    await ctx.step("busy slot: dropped by the reset (1006) within the deferral", async () => {
      const ended = await until(() => !busy.alive, limitS * 1000, 500);
      platform(ctx, ended, `the busy pair was still up ${limitS} s after the change`);
      const c = busy.guest.info ?? busy.data.info;
      platform(ctx, !ended || (c && (c.code === 1006 || c.code === 4008 || c.code === 4003 || c.code === 4000)), `the busy pair ended ${c?.code} ${c?.reason}`);
      return { ends: busy.ends(), afterS: c ? (c.at - t0.at) / 1000 : null };
    });
    await ctx.step("the busy slot's host readmits with B (it may be refused for a while); A stays refused", async () => {
      bSlot.secret = B;
      const refusals: string[] = [];
      const t1 = Date.now();
      const ok = await until(async () => {
        try {
          const l = await Live.open(bSlot);
          await l.rtt();
          l.stop();
          return true;
        } catch (e) {
          refusals.push(String(e).replace(/^Error: /, "").slice(0, 80));
          return false;
        }
      }, limitS * 1000, 10_000);
      expect(ok, "the busy slot never admitted the new secret: " + refusals.slice(-2).join(" | "));
      bSlot.secret = A;
      const old = await admits(bSlot, A);
      expect(old.startsWith("refused 401"), "the old secret got: " + old);
      return { readmittedAfterMs: Date.now() - t1, refusedBefore: refusals.length, oldSecret: old };
    });
  } finally {
    hib.stop();
    busy.stop();
    if (ctl.ws.readyState <= 1) ctl.vanish();
  }
}
