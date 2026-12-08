// SPDX-License-Identifier: AGPL-3.0-or-later
// Deferred and forced deploys, and rollback (design §3 "Versioning", §8; P5's watch.js, lag.js and
// deploy-at.sh). Sockets of three kinds sit in their own slots: a pair that has been quiet long
// enough to hibernate, a pair with steady traffic (a busy object), and a control-only host. Then
// the deploy runs, through the deployer, and the check watches what each kind does.
//
// What it proves (on Cloudflare):
//   - the front serves the new commit within a minute or so (versions mix for about 30 s);
//   - a hibernated pair survives, and works after; so does a control-only host;
//   - a busy pair is dropped with 1006 by Cloudflare's reset: about 300 s after a deferred deploy
//     (between 60 and 360 s), within 90 s of a forced one;
//   - the dropped host readmits, the phone knocks again, and the pair works on the new build;
//   - a fresh slot pairs on the new build.
// Objects don't report their own build: the front's /version commit and the sockets' behaviour are
// what is observed.
import { Live, Slot, expect, firstEnd, frontShows, hibernateWaitMs, mustDeployer, platform, randomCommit, sleep, until, type Ctx } from "../lib.ts";

interface Kit {
  hib: Live;
  busy: Live;
  ctl: { slot: Slot; host: import("../lib.ts").Sock };
}

async function setup(ctx: Ctx): Promise<Kit> {
  const hib = await Live.open(new Slot(ctx.target));
  const busy = await Live.open(new Slot(ctx.target));
  const ctlSlot = new Slot(ctx.target);
  const ctl = { slot: ctlSlot, host: await ctlSlot.hostUp() };
  busy.busy(250);
  // Probe now, then leave it idle: a probe right before the deploy would wake the object.
  expect((await hib.rtt()) >= 0, "the hibernated pair does not echo before the deploy");
  await sleep(hibernateWaitMs(ctx));
  return { hib, busy, ctl };
}

function stopAll(k: Kit): void {
  k.hib.stop();
  k.busy.stop();
  k.ctl.host.vanish();
}

/** Watch a kit through one deploy that has just returned at `deployedAt`. */
async function observe(ctx: Ctx, kit: Kit, commit: string, deployStart: number, deployedAt: number, forced: boolean, label: string): Promise<Record<string, unknown>> {
  const probe = new Slot(ctx.target);
  const front = await frontShows(probe, commit, deployedAt, 180_000);
  expect(front !== null, `the front did not serve ${commit} within 180 s`);
  const limitS = forced ? ctx.flags.num("forced-limit", 90) : ctx.flags.num("deferred-limit", 360);
  const minS = forced ? 0 : ctx.flags.num("deferred-min", 60);
  // Times run from the deploy command's start, not from when the front showed the commit.
  const ended = await until(() => !kit.busy.alive, Math.max(0, deployStart + limitS * 1000 - Date.now()), 500);
  const busyEnd = firstEnd(kit.busy.guest, kit.busy.data);
  const at = busyEnd ? (busyEnd - deployStart) / 1000 : null;
  platform(ctx, ended, `${label}: the busy pair was still up ${limitS} s after the deploy started`);
  if (ended) {
    platform(ctx, at !== null && at <= limitS, `${label}: the busy pair dropped ${at} s after the deploy started, later than the ${limitS} s limit`);
    const c = kit.busy.guest.info ?? kit.busy.data.info;
    platform(ctx, c && (c.code === 1006 || c.code === 4008), `${label}: the busy pair ended with ${c?.code} ${c?.reason}, want a reset (1006)`);
    platform(ctx, at !== null && at >= minS, `${label}: the busy pair dropped ${at} s after the deploy started, earlier than a deferred deploy allows (${minS} s)`);
  }
  // Hibernated pair and control-only host: untouched.
  platform(ctx, kit.hib.alive, `${label}: the hibernated pair closed: ${JSON.stringify(kit.hib.ends())}`);
  const hibRtt = kit.hib.alive ? await kit.hib.rtt().catch(() => -1) : -1;
  platform(ctx, hibRtt >= 0, `${label}: the hibernated pair no longer echoes`);
  kit.ctl.host.open && kit.ctl.host.send("ping");
  const pong = kit.ctl.host.open ? await kit.ctl.host.text(5000).catch(() => "") : "";
  platform(ctx, pong === "pong", `${label}: the control-only host got "${pong}" for ping`);
  // The dropped busy slot comes back: readmit, knock, pair.
  const again = await Live.open(kit.busy.slot).then(
    (l) => l,
    (e: Error) => e,
  );
  expect(again instanceof Live, `${label}: the busy slot did not pair again: ${String(again)}`);
  const againRtt = await again.rtt();
  again.stop();
  // A fresh slot, new object.
  const fresh = await Live.open(new Slot(ctx.target));
  const freshRtt = await fresh.rtt();
  fresh.stop();
  return { frontLiveMs: front, busyDroppedAfterS: at, busyEnd: kit.busy.ends(), hibernatedRttMs: hibRtt, busyRepairedRttMs: againRtt, freshRttMs: freshRtt };
}

async function routine(ctx: Ctx, forced: boolean): Promise<void> {
  const d = mustDeployer(ctx);
  const base = randomCommit("a");
  await ctx.step("deploy the starting build (forced, so every object is on it)", async () => {
    const r = await d.run("up", ["--commit", base, "--forced"]);
    const t = await frontShows(new Slot(ctx.target), base, r.endedAt, 180_000);
    expect(t !== null, "the front never showed " + base);
    await sleep(ctx.flags.num("settle", 60) * 1000);
    return { commit: base };
  });
  const kit = await setup(ctx);
  try {
    const next = randomCommit("b");
    await ctx.step(forced ? "deploy a new build, forced" : "deploy a new build, deferred (the default)", async () => {
      const r = await d.run("up", ["--commit", next, ...(forced ? ["--forced"] : [])]);
      return { commit: next, deployMs: r.endedAt - r.startedAt, ...(await observe(ctx, kit, next, r.startedAt, r.endedAt, forced, forced ? "forced" : "deferred")) };
    });
  } finally {
    stopAll(kit);
  }
}

export const deployDeferred = (ctx: Ctx): Promise<void> => routine(ctx, false);
export const deployForced = (ctx: Ctx): Promise<void> => routine(ctx, true);

export async function rollback(ctx: Ctx): Promise<void> {
  const d = mustDeployer(ctx);
  const forced = ctx.flags.has("forced");
  const a = randomCommit("a");
  const b = randomCommit("b");
  await ctx.step("deploy build A, then build B (both forced), so B is live and A is the previous version", async () => {
    for (const c of [a, b]) {
      const r = await d.run("up", ["--commit", c, "--forced"]);
      expect((await frontShows(new Slot(ctx.target), c, r.endedAt, 180_000)) !== null, "the front never showed " + c);
      await sleep(15_000);
    }
    await sleep(ctx.flags.num("settle", 60) * 1000);
    return { a, b };
  });
  const kit = await setup(ctx);
  try {
    await ctx.step(`roll back to A${forced ? " (forced)" : ""}`, async () => {
      const r = await d.run("rollback", forced ? ["--forced"] : []);
      return { deployMs: r.endedAt - r.startedAt, ...(await observe(ctx, kit, a, r.startedAt, r.endedAt, forced, "rollback")) };
    });
  } finally {
    stopAll(kit);
  }
}
